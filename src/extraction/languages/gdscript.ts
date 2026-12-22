import * as path from 'path';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getChildByField, getNodeText } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';

// PrestonKnopp/tree-sitter-gdscript (ABI 14). Where the wasm comes from and how
// to rebuild it: docs/grammars/tree-sitter-gdscript.md.
const text = (node: SyntaxNode, ctx: ExtractorContext): string => getNodeText(node, ctx.source);

/**
 * Only a complete literal is static: never search inside a nested expression.
 * A StringName `&"x"` names what a string does; a NodePath `^"x"` only where a
 * node path is read.
 */
function stringValue(node: SyntaxNode | null | undefined, ctx: ExtractorContext, nodePath = false): string | null {
  if (node?.type !== 'string' && node?.type !== 'string_name' && !(nodePath && node?.type === 'node_path')) return null;
  const value = text(node, ctx);
  const match = /^[&^]?(["'])([^\r\n\\]*?)\1$/.exec(value);
  return match?.[2] ?? null;
}

function addRef(ctx: ExtractorContext, node: SyntaxNode, name: string, kind: 'calls' | 'references' | 'function_ref' | 'imports' | 'extends' | 'instantiates'): void {
  const fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1];
  if (fromNodeId && name) ctx.addUnresolvedReference({
    fromNodeId, referenceName: name, referenceKind: kind,
    line: node.startPosition.row + 1, column: node.startPosition.column,
  });
}

/**
 * A scene node reference: `$::Panel::Label` for `$Panel/Label`. The `$` tells it
 * from a signal or a class of the same name, and `::` keeps the node's own name
 * as the tail a failed reference waits under, so it binds again when its scene
 * comes back. Godot allows neither `:` nor `/` in a node name. A `%` only says
 * the name is unique in its scene.
 */
function addNodePathRef(ctx: ExtractorContext, node: SyntaxNode, nodePath: string): void {
  const name = scenePathName(nodePath);
  if (name) addRef(ctx, node, name, 'references');
}

function scenePathName(nodePath: string): string | null {
  const segments = nodePath.trim().replace(/%/g, '').split('/').filter((s) => s !== '' && s !== '.' && s !== '..');
  return segments.length > 0 ? `$::${segments.join('::')}` : null;
}

/** `Panel/Label` for `$Panel/Label`, `$"Panel/Label"` and `%Label`. */
function writtenNodePath(node: SyntaxNode, ctx: ExtractorContext): string {
  return text(node, ctx).replace(/^\$/, '').replace(/["']/g, '');
}

function visitChildren(node: SyntaxNode, ctx: ExtractorContext): void {
  for (const child of node.namedChildren) ctx.visitNode(child);
}

function baseName(node: SyntaxNode, ctx: ExtractorContext): string | null {
  const literal = node.namedChildren.find((c) => c.type === 'string');
  if (literal) return stringValue(literal, ctx);
  const type = node.namedChildren.find((c) => c.type === 'type');
  // `extends "res://base.gd".Inner` is a type whose attribute starts with the path.
  return type ? text(type, ctx).replace(/^(["'])(.*?)\1/, '$2') : null;
}

function argumentsOf(call: SyntaxNode): SyntaxNode[] {
  return getChildByField(call, 'arguments')?.namedChildren ?? [];
}

/** The file `node` loads, when it is a `preload` or `load` call of a literal path. */
function loadedPath(node: SyntaxNode | null | undefined, ctx: ExtractorContext): string | null {
  const callee = node?.type === 'call' ? node.namedChild(0) : null;
  if (callee?.type !== 'identifier') return null;
  const name = text(callee, ctx);
  return name === 'preload' || name === 'load' ? stringValue(argumentsOf(node!)[0], ctx) : null;
}

/** Where a type path stops: reading a value through other bindings, and the text it makes. */
const MAX_TYPE_DEPTH = 8;
const MAX_TYPE_PATH = 200;

/**
 * What a binding holds: the script or scene a preload/load names, its declared
 * type, or what its value says. `body` is the one a local is declared in.
 */
function bindingType(node: SyntaxNode, ctx: ExtractorContext, depth = 0, body: SyntaxNode | null = null): string | null {
  const type = getChildByField(node, 'type');
  const declared = type?.type === 'type' ? text(type, ctx) : null;
  const value = getChildByField(node, 'value');
  if (!value) return declared;
  const loaded = loadedPath(value, ctx);
  const script = loaded && /\.(?:gd|tscn)$/.test(loaded) ? loaded : null;
  const made = loaded?.startsWith('uid://') ? 'scene' : madeBy(value, ctx);
  // `var hud: CanvasLayer = $HUD`: the type may be only the engine class of
  // what is there. The project's own type wins where there is one.
  if (declared && !script && !(made && /^\w+$/.test(declared))) return declared;
  const held = script ?? typePath(value, node, ctx, depth + 1);
  if (!held) return declared;
  // `:=` gives the binding its value's type for good, but of a scene that is
  // only the engine's class, and `=` gives none: another value may follow.
  const isFixed = node.type === 'const_statement' || (type?.type === 'inferred_type' && loaded === null && made !== 'scene');
  if (!isFixed && mayChange(node, body, ctx)) return declared;
  return declared && !script ? `(${declared}|${held})` : held;
}

/** How `value` says exactly what is held: a scene's node or instance, or a new object. */
function madeBy(value: SyntaxNode, ctx: ExtractorContext): 'scene' | 'new' | null {
  if (value.type === 'get_node') return 'scene';
  if (value.type === 'call') {
    const callee = value.namedChild(0);
    return callee && /^get_node(?:_or_null)?$/.test(text(callee, ctx)) ? 'scene' : null;
  }
  const last = value.type === 'attribute' ? partsOf(value).pop() : null;
  const method = last?.type === 'attribute_call' && last.namedChild(0) ? text(last.namedChild(0)!, ctx) : null;
  return method === 'new' ? 'new' : method === 'instantiate' ? 'scene' : null;
}

/** Where a tree assigns another value than null: to a name, and to a member of anything by its name. */
interface Assignments { names: Map<string, number[]>; members: Set<string> }
const assignmentsOfTree = new WeakMap<object, Assignments>();

function assignmentsOf(tree: SyntaxNode['tree'], ctx: ExtractorContext): Assignments {
  let found = assignmentsOfTree.get(tree);
  if (found) return found;
  assignmentsOfTree.set(tree, found = { names: new Map(), members: new Set() });
  for (const node of tree.rootNode.descendantsOfType('assignment')) {
    const left = node && getChildByField(node, 'left');
    if (!left || getChildByField(node, 'right')?.type === 'null') continue;
    if (left.type === 'identifier') {
      const name = text(left, ctx);
      const starts = found.names.get(name);
      if (starts) starts.push(node.startIndex);
      else found.names.set(name, [node.startIndex]);
    } else if (left.type === 'attribute') {
      const member = partsOf(left).pop();
      if (member?.type === 'identifier') found.members.add(text(member, ctx));
    }
  }
  return found;
}

/** Whether a binding may come to hold something else: a parameter always, a variable that the script assigns. */
function mayChange(node: SyntaxNode, body: SyntaxNode | null, ctx: ExtractorContext): boolean {
  const id = node.type === 'variable_statement' ? getChildByField(node, 'name') : null;
  if (!id) return true;
  const { names, members } = assignmentsOf(node.tree, ctx);
  const name = text(id, ctx);
  const starts = names.get(name) ?? [];
  if (!body) return starts.length > 0 || members.has(name);
  // The first one after the declaration: they are in the order of the source.
  let low = 0;
  for (let high = starts.length; low < high;) {
    const middle = (low + high) >> 1;
    if (starts[middle]! <= node.startIndex) low = middle + 1;
    else high = middle;
  }
  return low < starts.length && starts[low]! < body.endIndex;
}

/** The operator of a `binary_operator`: `is`, `is not`, `as`, `and`. */
function operatorOf(node: SyntaxNode): string {
  return node.children.filter((c) => !c.isNamed).map((c) => c.type).join(' ');
}

function typeName(node: SyntaxNode | null, ctx: ExtractorContext): string | null {
  return node?.type === 'identifier' || node?.type === 'attribute' ? text(node, ctx) : null;
}

/** The type a condition that held gives `name`: `name is Foo`, alone or joined by `and`. */
function narrowedType(condition: SyntaxNode | null, name: string, ctx: ExtractorContext, depth = 0): string | null {
  if (!condition || depth > MAX_TYPE_DEPTH) return null;
  if (condition.type === 'parenthesized_expression') return narrowedType(condition.namedChild(0), name, ctx, depth + 1);
  if (condition.type !== 'binary_operator') return null;
  const left = getChildByField(condition, 'left');
  const right = getChildByField(condition, 'right');
  const operator = operatorOf(condition);
  if (operator === 'and' || operator === '&&') {
    return narrowedType(right, name, ctx, depth + 1) ?? narrowedType(left, name, ctx, depth + 1);
  }
  return operator === 'is' && left?.type === 'identifier' && text(left, ctx) === name ? typeName(right, ctx) : null;
}

/** The `var` and `const` statements of a body, class or script by name, read once a tree. */
const bindingsOfTree = new WeakMap<object, Map<number, Map<string, SyntaxNode[]>>>();

function bindingsIn(scope: SyntaxNode, ctx: ExtractorContext): Map<string, SyntaxNode[]> {
  let scopes = bindingsOfTree.get(scope.tree);
  if (!scopes) bindingsOfTree.set(scope.tree, scopes = new Map());
  let bindings = scopes.get(scope.id);
  if (bindings) return bindings;
  scopes.set(scope.id, bindings = new Map());
  for (const child of scope.namedChildren) {
    if (child.type !== 'const_statement' && child.type !== 'variable_statement') continue;
    const id = getChildByField(child, 'name');
    if (!id) continue;
    const name = text(id, ctx);
    const same = bindings.get(name);
    if (same) same.push(child);
    else bindings.set(name, [child]);
  }
  return bindings;
}

/** What `name` is at `at`: its binding's type, null for a binding without one, or the name itself. */
function namedType(name: string, at: SyntaxNode, ctx: ExtractorContext, depth: number): string | null {
  if (name === 'self' || name === 'super') return name;
  // Parameters and preceding locals shadow class members, and bindings in a
  // sibling method or inner class are never in view. What an inner class does not
  // declare is left to resolution: its base, maybe in another file, comes before
  // the constants of the class around it.
  let scope: SyntaxNode | null = at.parent;
  while (scope) {
    if (scope.type === 'if_statement' || scope.type === 'elif_clause') {
      const body = getChildByField(scope, 'body');
      if (body && at.startIndex >= body.startIndex && at.endIndex <= body.endIndex) {
        const narrowed = narrowedType(getChildByField(scope, 'condition'), name, ctx);
        if (narrowed) return narrowed;
      }
    }
    if (scope.type === 'binary_operator') {
      // `x is Foo and x.go()`: the right side runs only when the left held.
      const right = getChildByField(scope, 'right');
      const operator = right && at.startIndex >= right.startIndex ? operatorOf(scope) : '';
      const narrowed = operator === 'and' || operator === '&&' ? narrowedType(getChildByField(scope, 'left'), name, ctx) : null;
      if (narrowed) return narrowed;
    }
    if (scope.type === 'for_statement') {
      const item = getChildByField(scope, 'left');
      const body = getChildByField(scope, 'body');
      if (item && text(item, ctx) === name && body && at.startIndex >= body.startIndex) {
        const explicit = getChildByField(scope, 'type');
        if (explicit) return text(explicit, ctx);
        const collection = getChildByField(scope, 'right');
        const type = collection && typePath(collection, scope, ctx, depth + 1);
        return type ? `${type}[in]` : null;
      }
    }
    if (scope.type === 'function_definition' || scope.type === 'lambda') {
      const params = getChildByField(scope, 'parameters');
      for (const param of params?.namedChildren ?? []) {
        const id = param.type === 'identifier' ? param : param.namedChildren.find((c) => c.type === 'identifier');
        if (id && text(id, ctx) === name) return bindingType(param, ctx, depth);
      }
    }
    if (scope.type === 'body' || scope.type === 'class_body' || scope.type === 'source') {
      const same = bindingsIn(scope, ctx).get(name) ?? [];
      for (let i = same.length - 1; i >= 0; i--) {
        const binding = same[i]!;
        if (scope.type === 'body' && binding.startIndex >= at.startIndex) continue;
        return bindingType(binding, ctx, depth, scope.type === 'body' ? scope : null);
      }
    }
    scope = scope.type === 'class_definition' ? null : scope.parent;
  }
  return name; // a globally registered class, or an unresolved dynamic receiver
}

/**
 * How `node` says what it is, for resolution to walk with declared types only:
 * a type, a name, a script's or scene's path or a scene node, then members
 * (`Game.sim`), calls (`self._make()`), items (`Game.shops[]`) and what a loop
 * over it gives (`self.shops[in]`). `(A|B)` is A, or B where A is no class of
 * the project; `(A&B)` is what both are. Null when nothing written says it.
 */
function typePath(node: SyntaxNode | null, at: SyntaxNode, ctx: ExtractorContext, depth = 0): string | null {
  if (!node || depth > MAX_TYPE_DEPTH) return null;
  switch (node.type) {
    case 'identifier': return namedType(text(node, ctx), at, ctx, depth);
    case 'parenthesized_expression':
    case 'await_expression': return typePath(node.namedChild(0), at, ctx, depth + 1);
    case 'get_node': return scenePathName(writtenNodePath(node, ctx));
    case 'binary_operator': return operatorOf(node) === 'as' ? typeName(getChildByField(node, 'right'), ctx) : null;
    case 'conditional_expression': {
      const arms = [getChildByField(node, 'left'), getChildByField(node, 'right')].filter((arm) => arm?.type !== 'null');
      const paths = arms.map((arm) => typePath(arm, at, ctx, depth + 1));
      if (paths.length === 0 || !paths.every(Boolean)) return null;
      return paths.length === 1 || paths[0] === paths[1] ? paths[0]! : `(${paths[0]}&${paths[1]})`;
    }
    case 'subscript': return itemPath(typePath(node.namedChild(0), at, ctx, depth + 1));
    case 'call': {
      const callee = node.namedChild(0);
      if (callee?.type !== 'identifier') return null;
      const name = text(callee, ctx);
      return name === 'preload' || name === 'load' ? loadedPath(node, ctx) || null : calledPath('self', name, node, ctx);
    }
    case 'attribute': {
      const [first, ...members] = partsOf(node);
      let path = typePath(first ?? null, at, ctx, depth + 1);
      for (const member of members) path = memberPath(path, member, ctx);
      return path;
    }
    default: return null;
  }
}

/** What an attribute joins with dots, without the comments between. */
function partsOf(attribute: SyntaxNode): SyntaxNode[] {
  return attribute.namedChildren.filter((c) => c.type !== 'comment');
}

function itemPath(path: string | null): string | null {
  return path && `${path}[]`;
}

/** What `path.name(...)` gives: `new` the class itself, `get_node` of the script's own a scene node. */
function calledPath(path: string, name: string, call: SyntaxNode, ctx: ExtractorContext): string | null {
  if (name === 'new') return path;
  if (path === 'self' && (name === 'get_node' || name === 'get_node_or_null')) {
    const written = stringValue(argumentsOf(call)[0], ctx, true);
    return written ? scenePathName(written) : null;
  }
  return `${path}.${name}()`;
}

function memberPath(path: string | null, member: SyntaxNode, ctx: ExtractorContext): string | null {
  if (!path || path.length > MAX_TYPE_PATH) return null;
  if (member.type === 'identifier') return `${path}.${text(member, ctx)}`;
  const name = member.namedChild(0);
  if (name?.type !== 'identifier') return null;
  if (member.type === 'attribute_call') return calledPath(path, text(name, ctx), member, ctx);
  return member.type === 'attribute_subscript' ? itemPath(`${path}.${text(name, ctx)}`) : null;
}

/** The method a callable names: `m`, `self.m`, `other.m` or `Callable(other, "m")`, each maybe with `.bind(...)`. */
function callableMethod(node: SyntaxNode | undefined, ctx: ExtractorContext): string | null {
  if (node?.type === 'identifier') return text(node, ctx);
  if (node?.type === 'attribute') {
    const parts = partsOf(node);
    const last = parts[parts.length - 1];
    if (last?.type === 'attribute_call' && last.namedChild(0) && text(last.namedChild(0)!, ctx) === 'bind') parts.pop();
    const method = parts.pop();
    if (method?.type === 'call' && parts.length === 0) return callableMethod(method, ctx);
    if (method?.type !== 'identifier') return null;
    if (parts.length === 0) return text(method, ctx);
    let owner = typePath(parts[0]!, node, ctx);
    for (const part of parts.slice(1)) owner = memberPath(owner, part, ctx);
    return owner && `${owner}.${text(method, ctx)}`;
  }
  if (node?.type === 'call' && node.namedChild(0) && text(node.namedChild(0)!, ctx) === 'Callable') {
    const args = argumentsOf(node);
    const method = stringValue(args[1], ctx);
    const owner = method ? typePath(args[0] ?? null, node, ctx) : null;
    return owner && (owner === 'self' ? method : `${owner}.${method}`);
  }
  return null;
}

/**
 * The handler a connect registers, at the connect's own position so the signal
 * pass can pair the two. Godot 3 names it in two arguments: `self, "m"`.
 */
function addHandlerRef(ctx: ExtractorContext, site: SyntaxNode, args: SyntaxNode[], at: number): void {
  const target = args[at];
  const godot3 = target?.type === 'identifier' && text(target, ctx) === 'self';
  const method = godot3 ? stringValue(args[at + 1], ctx) : callableMethod(target, ctx);
  if (method) addRef(ctx, site, method, 'function_ref');
}

/**
 * The handlers a connect registers. A first argument that is a string names the
 * signal, and three arguments mean `Object.connect(sig, self, "m")`, with the
 * signal maybe in a variable. Two arguments can be `sig.connect(m, flags)` or
 * `object.connect(sig, m)`, which only resolution can tell: each that isn't
 * written as flags is filed, and only a method of that name binds.
 */
function addConnectHandlers(ctx: ExtractorContext, site: SyntaxNode, args: SyntaxNode[]): void {
  if (stringValue(args[0], ctx) !== null || args.length >= 3) {
    addHandlerRef(ctx, site, args, 1);
    return;
  }
  addHandlerRef(ctx, site, args, 0);
  const second = args[1];
  if (second && second.type !== 'integer' && !/\bCONNECT_/.test(text(second, ctx))) addHandlerRef(ctx, site, args, 1);
}

/** Three arguments are `Object.connect`: the receiver isn't a signal, whatever else it is. */
function isObjectConnect(args: SyntaxNode[]): boolean {
  return args.length >= 3;
}

/** The names of a script's methods, its inner classes' included, read once a tree. */
const methodsOfTree = new WeakMap<object, Set<string>>();

function methodNames(tree: SyntaxNode['tree'], ctx: ExtractorContext): Set<string> {
  let names = methodsOfTree.get(tree);
  if (names) return names;
  methodsOfTree.set(tree, names = new Set());
  const bodies: SyntaxNode[] = [tree.rootNode];
  for (let body = bodies.pop(); body; body = bodies.pop()) {
    for (const child of body.namedChildren) {
      const name = child.type === 'function_definition' ? getChildByField(child, 'name') : null;
      if (name) names.add(text(name, ctx));
      const inner = child.type === 'class_definition' ? getChildByField(child, 'body') : null;
      if (inner) bodies.push(inner);
    }
  }
  return names;
}

/** Where an expression is a value handed on, and not read, called or compared. */
const HANDING_ON: ReadonlySet<string> = new Set(['arguments', 'array', 'assignment', 'pair', 'return_statement', 'variable_statement', 'const_statement']);

/** Whether `node` is handed on. What a `connect` is given is filed with the signal. */
function isHandedOn(node: SyntaxNode, ctx: ExtractorContext): boolean {
  const parent = node.parent;
  if (!parent || !HANDING_ON.has(parent.type)) return false;
  // `{fire = 1}`: the key is the text "fire".
  if (parent.type === 'pair' && getChildByField(parent, 'left')?.id === node.id) return false;
  const callee = parent.type === 'arguments' ? parent.parent?.namedChild(0) : null;
  return !callee || text(callee, ctx) !== 'connect';
}

/** A method handed on as a value: `add_undo_method(undo)`, `[_on_a]`, `_on_b.bind(1)`, `Callable(self, "m")`. */
function addMethodValue(ctx: ExtractorContext, node: SyntaxNode): void {
  let method: string | null = null;
  if (node.type === 'identifier') {
    const name = text(node, ctx);
    if (methodNames(node.tree, ctx).has(name) && isHandedOn(node, ctx) && namedType(name, node, ctx, 0) === name) method = name;
  } else if (node.type === 'attribute') {
    const parts = partsOf(node);
    const last = parts[parts.length - 1];
    const isBound = last?.type === 'attribute_call' && last.namedChild(0) && text(last.namedChild(0)!, ctx) === 'bind';
    const isOwn = parts.length === 2 && last?.type === 'identifier' && text(parts[0]!, ctx) === 'self' && methodNames(node.tree, ctx).has(text(last, ctx));
    if ((isBound || isOwn) && isHandedOn(node, ctx)) method = callableMethod(node, ctx);
  } else if (isHandedOn(node, ctx)) {
    method = callableMethod(node, ctx);
  }
  if (method) addRef(ctx, node, method, 'function_ref');
}

/**
 * A signal's use is filed as `<signal>.emit` or `<signal>.connect`. The name is
 * what tells the signal pass the two apart: it stays on the edge as `refName`.
 */
function addSignalUse(ctx: ExtractorContext, site: SyntaxNode, signal: string, method: string): void {
  addRef(ctx, site, `${signal}.${method === 'connect' ? 'connect' : 'emit'}`, 'references');
}

/** Which argument of a method that calls another by name holds the name. */
const NAMING_ARGUMENT = new Map([['call', 0], ['call_deferred', 0], ['callv', 0], ['rpc', 0], ['rpc_id', 1]]);

/** `object.call_deferred("m")` calls `object.m`. */
function addNamedCall(ctx: ExtractorContext, site: SyntaxNode, owner: string, name: string, args: SyntaxNode[]): void {
  const at = NAMING_ARGUMENT.get(name);
  const method = at === undefined ? null : stringValue(args[at], ctx);
  if (method) addRef(ctx, site, owner === 'self' ? method : `${owner}.${method}`, 'calls');
}

/** Shared by declaration and function-body walkers. The caller walks children. */
function expression(node: SyntaxNode, ctx: ExtractorContext): boolean {
  if (node.type === 'get_node') {
    addNodePathRef(ctx, node, writtenNodePath(node, ctx));
    return true;
  }
  if (node.type === 'identifier') {
    addMethodValue(ctx, node);
    return false;
  }
  if (node.type === 'call') {
    const callee = node.namedChild(0);
    if (callee?.type !== 'identifier') return true;
    const name = text(callee, ctx);
    const args = argumentsOf(node);
    if (name === 'preload' || name === 'load') {
      const file = loadedPath(node, ctx);
      if (file) {
        ctx.createNode('import', file, node, { signature: text(node, ctx) });
        addRef(ctx, node, file, 'imports');
        // A second reference from the file itself: the symbol's says who loads
        // it, and the file's is the one a file's list of imports reads.
        const fileId = ctx.nodeStack[0];
        if (fileId && fileId !== ctx.nodeStack[ctx.nodeStack.length - 1]) {
          ctx.addUnresolvedReference({ fromNodeId: fileId, referenceName: file, referenceKind: 'imports',
            line: node.startPosition.row + 1, column: node.startPosition.column });
        }
      }
    } else if (name === 'get_node' || name === 'get_node_or_null' || name === 'has_node') {
      const nodePath = stringValue(args[0], ctx, true);
      if (nodePath) addNodePathRef(ctx, node, nodePath);
    } else if (name === 'emit_signal' || name === 'connect') {
      const signal = stringValue(args[0], ctx);
      if (signal) addSignalUse(ctx, node, signal, name);
      if (name === 'connect') addConnectHandlers(ctx, node, args);
    } else if (name === 'super') {
      // From the end: the method around this call is one of the last nodes made.
      const id = ctx.nodeStack[ctx.nodeStack.length - 1];
      let at = ctx.nodes.length - 1;
      while (at >= 0 && ctx.nodes[at]!.id !== id) at--;
      const owner = ctx.nodes[at];
      if (owner?.kind === 'method') addRef(ctx, node, `super.${owner.name}`, 'calls');
    } else if (name === 'Callable') {
      addMethodValue(ctx, node);
    } else {
      addRef(ctx, node, name, 'calls');
      addNamedCall(ctx, node, 'self', name, args);
    }
    return true;
  }
  if (node.type === 'attribute') {
    addMethodValue(ctx, node);
    const parts = partsOf(node);
    // The path of what stands before each part, and of what stands before that.
    let before: string | null = null;
    let owner = parts[0] ? typePath(parts[0], node, ctx) : null;
    for (let i = 1; i < parts.length; i++) {
      if (i > 1) {
        before = owner;
        owner = memberPath(owner, parts[i - 1]!, ctx);
      }
      const call = parts[i]!;
      if (call.type !== 'attribute_call') continue;
      const method = call.namedChild(0);
      if (method?.type !== 'identifier') continue;
      const name = text(method, ctx);
      const args = argumentsOf(call);
      // An unknown receiver hides which signal this is, but not its handler.
      if (!owner) {
        if (name === 'connect') addConnectHandlers(ctx, call, args);
        continue;
      }
      // A method held as a callable: `_changed.call_deferred()`. Godot 4's `_shoot.rpc()`
      // runs that method on remote peers. It is what is written, not its type. A
      // string is a name to an object and an argument to a callable, so both are
      // filed, and only one of a method binds. A local or parameter of the
      // method's name hides it, and then the owner isn't that name.
      if (NAMING_ARGUMENT.has(name)) {
        addNamedCall(ctx, call, owner, name, args);
        const holder = parts[i - 1]!;
        const held = holder.type === 'identifier' ? text(holder, ctx) : 'self';
        if (held !== 'self' && (i === 1 ? owner === held : before)) addRef(ctx, call, i === 1 ? held : `${before}.${held}`, 'calls');
        continue;
      }
      const named = stringValue(args[0], ctx);
      if ((name === 'emit_signal' || name === 'connect') && named) {
        addSignalUse(ctx, call, owner === 'self' ? named : `${owner}.${named}`, name);
        if (name === 'connect') addConnectHandlers(ctx, call, args);
      } else if (name === 'emit' || name === 'connect') {
        if (name === 'emit' || !isObjectConnect(args)) addSignalUse(ctx, call, owner, name);
        if (name === 'connect') addConnectHandlers(ctx, call, args);
      } else if (name === 'new') {
        addRef(ctx, call, owner, 'instantiates');
      } else {
        addRef(ctx, call, `${owner}.${name}`, 'calls');
      }
    }
    return true;
  }
  return false;
}

export const gdscriptExtractor: LanguageExtractor = {
  functionTypes: ['function_definition'],
  methodTypes: ['function_definition'],
  classTypes: ['class_definition'],
  interfaceTypes: [], structTypes: [], enumTypes: [], typeAliasTypes: [],
  // The generic walk is off: `expression` below files every call, since the
  // generic one would lose the receiver and read `emit` and `connect` as calls.
  // It covers `f()`, `super()`, calls on whatever `typePath` can write down
  // (`a.b.c()`, `a().b()`, `a[0].b()`), `Type.new()`, `sig.emit()`, the two forms
  // of connect, methods named in a string, `preload` / `load` and node paths. A
  // connect's handler is filed from any receiver: it's in the arguments.
  importTypes: [], callTypes: [], variableTypes: [],
  nameField: 'name', bodyField: 'body', paramsField: 'parameters', returnField: 'return_type',
  docstringStepOverTypes: ['annotation'],
  getSignature: (node, source) => {
    const params = getChildByField(node, 'parameters');
    const result = getChildByField(node, 'return_type');
    return params ? getNodeText(params, source) + (result ? ` -> ${getNodeText(result, source)}` : '') : undefined;
  },
  isStatic: (node) => node.namedChildren.some((c) => c.type === 'static_keyword'),
  visitNode: (node, ctx) => {
    if (node.type === 'source') {
      // A .gd file IS a class; class_name only registers its global name.
      // Its declaration and extends are siblings of its methods in this AST.
      const declaration = node.namedChildren.find((c) => c.type === 'class_name_statement');
      const name = declaration && getChildByField(declaration, 'name');
      const extendsClause = node.namedChildren.find((c) => c.type === 'extends_statement') ??
        declaration?.namedChildren.find((c) => c.type === 'extends_statement');
      const cls = ctx.createNode('class', name ? text(name, ctx) : path.posix.basename(ctx.filePath, path.posix.extname(ctx.filePath)), node, {
        isExported: !!name,
        signature: extendsClause ? text(extendsClause, ctx) : undefined,
      });
      if (cls) ctx.pushScope(cls.id);
      visitChildren(node, ctx);
      if (cls) ctx.popScope();
      return true;
    }
    if (node.type === 'class_definition') {
      const name = getChildByField(node, 'name');
      const body = getChildByField(node, 'body');
      const base = getChildByField(node, 'extends');
      if (name) {
        const cls = ctx.createNode('class', text(name, ctx), node, { signature: base ? text(base, ctx) : undefined });
        if (cls) ctx.pushScope(cls.id);
        if (base) ctx.visitNode(base);
        if (body) visitChildren(body, ctx);
        if (cls) ctx.popScope();
      }
      return true;
    }
    if (node.type === 'class_name_statement') {
      visitChildren(node, ctx); // Godot 3 permits `class_name Player extends Node`.
      return true;
    }
    if (node.type === 'extends_statement') {
      const base = baseName(node, ctx);
      if (base) addRef(ctx, node, base, 'extends');
      return true;
    }
    if (node.type === 'signal_statement' || node.type === 'variable_statement' || node.type === 'const_statement') {
      const name = getChildByField(node, 'name');
      const accessors = getChildByField(node, 'setget');
      const value = getChildByField(node, 'value');
      // `const Foo = preload("foo.gd")`: the script is the binding's type. A
      // subclass reads it from here, as it can't see the declaration.
      const script = node.type === 'signal_statement' ? null : bindingType(node, ctx);
      const member = name && ctx.createNode(accessors ? 'property' : node.type === 'const_statement' ? 'constant' : 'field', text(name, ctx), node, {
        signature: text(node, ctx).split(/\r?\n/)[0],
        ...(node.type === 'signal_statement' ? { decorators: ['signal'] } : {}),
        ...(script ? { returnType: script } : {}),
      });
      // Initializer calls belong to the enclosing class, and use the body
      // walker so nested lambdas keep the normal function boundary behavior.
      if (value) ctx.walkInitializer(value);
      if (accessors && member) {
        ctx.pushScope(member.id);
        // `var hp: int: set = _set_hp`: the accessor is a named method.
        for (const part of accessors.namedChildren) {
          if (part.type === 'setter' || part.type === 'getter') addRef(ctx, part, text(part, ctx), 'function_ref');
        }
        ctx.visitFunctionBody(accessors, member.id);
        ctx.popScope();
      }
      return true;
    }
    if (node.type === 'enum_definition') {
      const name = getChildByField(node, 'name');
      const en = name ? ctx.createNode('enum', text(name, ctx), node) : null;
      if (en) ctx.pushScope(en.id);
      const body = getChildByField(node, 'body');
      for (const member of body?.namedChildren ?? []) {
        const id = getChildByField(member, 'left');
        if (id) ctx.createNode('enum_member', text(id, ctx), member, { signature: text(member, ctx) });
      }
      if (en) ctx.popScope();
      return true;
    }
    if (expression(node, ctx)) {
      visitChildren(node, ctx);
      return true;
    }
    return false;
  },
  visitBodyNode: expression,
};
