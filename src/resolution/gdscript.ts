/** GDScript uses exact script paths and class ownership, never global method-name guesses. */
import * as path from 'path';
import type { QueryBuilder } from '../db/queries';
import type { Node, NodeKind, ReferenceKind } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';

const SCENE_PATH_PREFIX = '$::';

export const GODOT_PROJECT_FILE = 'project.godot';

/** The module-config snapshot's key for what a project's scripts and scenes are. */
export const GODOT_STRUCTURE_KEY = 'godot:structure';

function projectDir(fromFile: string, ctx: ResolutionContext): string {
  let dir = path.posix.dirname(fromFile);
  while (dir !== '.' && !ctx.fileExists(path.posix.join(dir, GODOT_PROJECT_FILE))) dir = path.posix.dirname(dir);
  return dir;
}

/** The `[autoload]` section of a project.godot: all a resolver reads from it. */
export function godotAutoloadSection(config: string): string {
  return /^\[autoload\][ \t]*\r?\n([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(config)?.[1] ?? '';
}

/** Its names and their values, the first of each. */
function autoloadsIn(config: string): Map<string, string> {
  const autoloads = new Map<string, string>();
  for (const line of godotAutoloadSection(config).split(/\r?\n/)) {
    const eq = line.indexOf('=');
    const name = line.slice(0, eq).trim();
    if (eq > 0 && !autoloads.has(name)) autoloads.set(name, line.slice(eq + 1).trim());
  }
  return autoloads;
}

/**
 * What a script's references read besides its own text and the names they bind
 * to: which Godot files exist, what runs on each scene node, and what each script
 * class is called and extends, its signals, its typed bindings and what hides one. `extends
 * "res://base.gd"` waits for a file, `$Panel` and an autoload scene for what is
 * attached where, `Types.save()` for a class_name, `Bus.fired.connect` for a
 * signal, and `preload("uid://…")` for the file that has it. `read` gives a
 * project.godot, and the first line at least of any other file. Null without
 * Godot files.
 */
export function godotStructureText(
  queries: Pick<QueryBuilder, 'getFilePathsByLanguages' | 'getNodesByKindAndLanguage'>,
  read: (file: string) => string | null
): string | null {
  const files = queries.getFilePathsByLanguages(['gdscript', 'godot_resource']);
  if (files.length === 0) return null;
  const inScript = (kind: NodeKind) => queries.getNodesByKindAndLanguage(kind, 'gdscript');
  // A node without a script is read only beside one of its name that has one.
  const components = queries.getNodesByKindAndLanguage('component', 'godot_resource');
  const scripted = new Set(components.filter((n) => n.returnType).map((n) => n.name));
  const attached = components.filter((n) => scripted.has(n.name)).map((n) => `${n.qualifiedName}=${n.returnType ?? ''}`);
  const classNodes = inScript('class');
  const classes = classNodes.map((n) => `${n.filePath}|${n.qualifiedName}|${n.isExported ? 'global' : ''}|${n.signature ?? ''}`);
  // A signal's use is filed under `emit` or `connect`, so a signal coming or
  // going wakes nothing by its name; a binding's type is read by what inherits it.
  const constants = inScript('constant');
  const bindings = [...inScript('field'), ...inScript('property'), ...constants];
  const typeOfBinding = (n: Node): string => n.returnType ?? (n.decorators?.includes('signal') ? n.decorators.join() : '');
  // What a call gives is read by what is called on it. Most methods give a
  // type of the engine's, which nothing in the project is found through.
  const named = new Set([...classNodes, ...constants].map((n) => n.name));
  const methods = inScript('method');
  const givenBy = (n: Node): string => {
    const given = /\) -> (.+)$/.exec(n.signature ?? '')?.[1] ?? '';
    return given.match(/\w+/g)?.some((name) => named.has(name)) ? given : '';
  };
  // Every name a type is read under. A member that says no type still counts
  // when it has one of these: it hides what a base, a class around it or the
  // project has by that name.
  const typedNames = new Set([...named, ...bindings.filter(typeOfBinding).map((n) => n.name), ...methods.filter(givenBy).map((n) => n.name)]);
  for (const file of files) {
    if (path.posix.basename(file) !== GODOT_PROJECT_FILE) continue;
    for (const name of autoloadsIn(read(file) ?? '').keys()) typedNames.add(name);
  }
  const members = bindings.filter((n) => typedNames.has(n.name)).map((n) => `${n.kind} ${n.qualifiedName}:${typeOfBinding(n)}`);
  const returns = methods.filter((n) => typedNames.has(n.name)).map((n) => `${n.qualifiedName} -> ${givenBy(n)}`);
  const uids = files.map((file) => `${file}=${uidOf(file, read) ?? ''}`);
  return [...uids.sort(), ...attached.sort(), ...classes.sort(), ...members.sort(), ...returns.sort()].join('\n');
}

/** Godot's scene nodes, read once per generation of the node list. */
interface SceneIndex {
  /** Script file -> the scene files it is attached to a node of. */
  scenesOfScript: Map<string, string[]>;
  /** Scene file -> what runs on its root node, as written. */
  rootOfScene: Map<string, string>;
  /** Scene file -> a node's path, or any tail of it -> the nodes there. */
  atPathInScene: Map<string, Map<string, Node[]>>;
  /** Project directory -> the same, keeping two: one more says only that it isn't the one there is. */
  atPathInProject: Map<string, Map<string, Node[]>>;
  /** `uid://...` -> the script or scene it is, or null for two. Read when the first is asked for. */
  fileOfUid?: Map<string, string | null>;
}

const sceneIndexes = new WeakMap<readonly Node[], SceneIndex>();

function scenePathOf(node: Node): string | undefined {
  return node.qualifiedName.split('::node:')[1];
}

function addAtPath(index: Map<string, Map<string, Node[]>>, where: string, at: string, node: Node, keep = Infinity): void {
  let paths = index.get(where);
  if (!paths) index.set(where, paths = new Map());
  const nodes = paths.get(at);
  if (!nodes) paths.set(at, [node]);
  else if (nodes.length < keep) nodes.push(node);
}

function sceneIndexOf(ctx: ResolutionContext): SceneIndex {
  const components = ctx.getNodesByKind('component');
  let index = sceneIndexes.get(components);
  if (index) return index;
  index = { scenesOfScript: new Map(), rootOfScene: new Map(), atPathInScene: new Map(), atPathInProject: new Map() };
  const projectOfScene = new Map<string, string>();
  for (const node of components) {
    if (node.language !== 'godot_resource') continue;
    const scenePath = scenePathOf(node);
    if (scenePath === undefined) continue;
    let project = projectOfScene.get(node.filePath);
    if (project === undefined) projectOfScene.set(node.filePath, project = projectDir(node.filePath, ctx));
    for (let at = scenePath, slash = 0; slash >= 0; slash = at.indexOf('/'), at = at.slice(slash + 1)) {
      addAtPath(index.atPathInScene, node.filePath, at, node);
      addAtPath(index.atPathInProject, project, at, node, 2);
    }
    if (!node.returnType) continue;
    if (!scenePath.includes('/')) index.rootOfScene.set(node.filePath, node.returnType);
    if (!node.returnType.endsWith('.gd')) continue;
    const script = gdscriptPath(node.returnType, node.filePath, ctx);
    if (!script) continue;
    const scenes = index.scenesOfScript.get(script);
    if (!scenes) index.scenesOfScript.set(script, [node.filePath]);
    else if (!scenes.includes(node.filePath)) scenes.push(node.filePath);
  }
  sceneIndexes.set(components, index);
  return index;
}

/** A script's `uid://` is in a `.gd.uid` beside it, and a scene's in the scene's first line. */
function uidOf(file: string, read: (file: string) => string | null): string | undefined {
  if (file.endsWith('.gd')) return read(`${file}.uid`)?.trim();
  return file.endsWith('.tscn') ? /^\[gd_scene[^\n]*\buid="([^"]+)"/.exec(read(file) ?? '')?.[1] : undefined;
}

/** The script or scene a `uid://` is. */
function fileOfUid(uid: string, ctx: ResolutionContext): string | null {
  const index = sceneIndexOf(ctx);
  if (!index.fileOfUid) {
    index.fileOfUid = new Map();
    for (const file of ctx.getAllFiles()) {
      const written = uidOf(file, (at) => ctx.readFile(at));
      if (written) index.fileOfUid.set(written, index.fileOfUid.has(written) ? null : file);
    }
  }
  return index.fileOfUid.get(uid) ?? null;
}

/** The script file `specifier` runs: itself, or the script on the root of a scene, through any scene that instances another. */
function scriptAt(specifier: string, fromFile: string, ctx: ResolutionContext): string | null {
  let written = specifier;
  let from = fromFile;
  const roots = sceneIndexOf(ctx).rootOfScene;
  for (let depth = 0; depth < 8; depth++) {
    const file = gdscriptPath(written, from, ctx);
    if (!file || file.endsWith('.gd')) return file;
    const root = file.endsWith('.tscn') ? roots.get(file) : undefined;
    if (!root) return null;
    written = root;
    from = file;
  }
  return null;
}

/** A project's autoload names and values, read once per text of its project.godot. */
const autoloadsByText = new WeakMap<ResolutionContext, Map<string, { config: string | null; names: Map<string, string> }>>();

function autoloadsOf(project: string, ctx: ResolutionContext): Map<string, string> {
  const config = ctx.readFile(path.posix.join(project, GODOT_PROJECT_FILE));
  let projects = autoloadsByText.get(ctx);
  if (!projects) autoloadsByText.set(ctx, projects = new Map());
  const known = projects.get(project);
  if (known && known.config === config) return known.names;
  const names = autoloadsIn(config ?? '');
  projects.set(project, { config, names });
  return names;
}

/**
 * The script an autoload value runs: `*res://a.gd`, or the script on the root
 * of `*res://a.tscn`, either maybe by its `uid://`. A value without `*` isn't a
 * global name.
 */
function autoloadScript(value: string, ref: UnresolvedRef, ctx: ResolutionContext): string | null {
  const written = /^"\*((?:res|uid):\/\/[^"\r\n]+)"[ \t]*$/.exec(value)?.[1];
  return written ? scriptAt(written, ref.filePath, ctx) : null;
}

export function gdscriptPath(specifier: string, fromFile: string, ctx: ResolutionContext): string | null {
  let target: string;
  if (specifier.startsWith('uid://')) return fileOfUid(specifier, ctx);
  if (specifier.startsWith('res://')) {
    // res:// is relative to the nearest Godot project, including in monorepos.
    const dir = projectDir(fromFile, ctx);
    const relative = path.posix.normalize(specifier.slice(6));
    if (relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative)) return null;
    target = path.posix.join(dir, relative);
  } else if (!specifier.includes('://') && !path.posix.isAbsolute(specifier)) {
    target = path.posix.join(path.posix.dirname(fromFile), specifier);
  } else return null;
  target = path.posix.normalize(target);
  if (target === '..' || target.startsWith('../') || path.posix.isAbsolute(target)) return null;
  return ctx.getNodesInFile(target).some((n) => n.kind === 'file') ? target : null;
}

/** A file's nodes by qualified name, read once per generation of its node list. */
const filesByQualifiedName = new WeakMap<readonly Node[], Map<string, Node[]>>();

function nodesAt(file: string, qualifiedName: string, ctx: ResolutionContext): readonly Node[] {
  const nodes = ctx.getNodesInFile(file);
  let index = filesByQualifiedName.get(nodes);
  if (!index) {
    filesByQualifiedName.set(nodes, index = new Map());
    for (const node of nodes) {
      const same = index.get(node.qualifiedName);
      if (same) same.push(node);
      else index.set(node.qualifiedName, [node]);
    }
  }
  return index.get(qualifiedName) ?? [];
}

function classAt(file: string, qualifiedName: string, ctx: ResolutionContext): Node | undefined {
  return nodesAt(file, qualifiedName, ctx).find((n) => n.kind === 'class' && n.language === 'gdscript');
}

function outerName(qualifiedName: string): string {
  const at = qualifiedName.lastIndexOf('::');
  return at < 0 ? '' : qualifiedName.slice(0, at);
}

/** The class a reference is written in: the nearest one around the symbol it comes from. */
function ownerOf(ref: UnresolvedRef, ctx: ResolutionContext): Node | undefined {
  const caller = ctx.getNodeById?.(ref.fromNodeId);
  if (!caller) {
    return ctx.getNodesInFile(ref.filePath)
      .filter((n) => n.kind === 'class' && n.language === 'gdscript' && n.startLine <= ref.line && n.endLine >= ref.line)
      .sort((a, b) => b.qualifiedName.length - a.qualifiedName.length)[0];
  }
  for (let name = caller.qualifiedName; name; name = outerName(name)) {
    const cls = classAt(ref.filePath, name, ctx);
    if (cls) return cls;
  }
  return undefined;
}

/** The class a script is: its first, as the others are inside it. */
function scriptClass(file: string, ctx: ResolutionContext): Node | undefined {
  return ctx.getNodesInFile(file).find((n) => n.kind === 'class' && n.language === 'gdscript' && !n.qualifiedName.includes('::'));
}

const isBinding = (n: Node): boolean => n.kind === 'constant' || n.kind === 'field' || n.kind === 'property';
const isMethod = (n: Node): boolean => n.kind === 'method' || n.kind === 'function';
const isSignal = (n: Node): boolean => n.kind === 'field' && !!n.decorators?.includes('signal');

/**
 * What a type path arrives at: a class of the project, a `PackedScene` file, or
 * a typed `Array` or `Dictionary` as written, to be read from where it was.
 */
type Arrival = { cls: Node } | { scene: string } | { container: string; from: UnresolvedRef };

const arriveAt = (cls: Node | undefined): Arrival | undefined => cls && { cls };

/**
 * One type path resolves others: what a member says it holds, what a method says
 * it returns. Each step of one can open a path of as many steps, so the depth
 * alone would let a few lines cost minutes: a reference has so many paths to read.
 */
const MAX_TYPE_DEPTH = 24;
const MAX_TYPE_PATHS = 500;
let pathsLeft = MAX_TYPE_PATHS;

/** `ref`, as if written by `node`: a name means what it does where it is written. */
function writtenBy(node: Node, ref: UnresolvedRef): UnresolvedRef {
  return { ...ref, fromNodeId: node.id, filePath: node.filePath, line: node.startLine };
}

/** The first place from `from` on, outside any bracket, where `isEnd` holds. */
function outsideBrackets(written: string, from: number, isEnd: (at: string) => boolean): number {
  let open = 0;
  for (let i = from; i < written.length; i++) {
    if (open === 0 && isEnd(written[i]!)) return i;
    if (written[i] === '[' || written[i] === '(') open++;
    else if (written[i] === ']' || written[i] === ')') open--;
  }
  return written.length;
}

/** Where the first name, path, container or choice of a type path ends. */
function rootLength(written: string): number {
  const bracketed = /^(?:Array|Dictionary)(?=\[)|^(?=\()/.exec(written);
  if (bracketed) {
    const open = bracketed[0].length;
    const inner = outsideBrackets(written, open + 1, (at) => at === ']' || at === ')');
    return Math.min(inner + 1, written.length);
  }
  const root = /^\$::[^.[]+|^uid:\/\/\w+|^.*?\.(?:gd|tscn)(?=$|[.[])|^\w+/.exec(written);
  return root ? root[0].length : written.length;
}

/** `Array[Foo]`'s one argument, `Dictionary[K, V]`'s two. */
function typeArguments(container: string): string[] {
  const inner = container.slice(container.indexOf('[') + 1, -1);
  const comma = outsideBrackets(inner, 0, (at) => at === ',');
  return [inner.slice(0, comma), inner.slice(comma + 1)].map((type) => type.trim()).filter(Boolean);
}

/** What Godot's own methods of a typed container give, of its items and of itself. */
const ITEM_METHODS: ReadonlySet<string> = new Set(['back', 'front', 'get', 'get_or_add', 'max', 'min', 'pick_random', 'pop_at', 'pop_back', 'pop_front']);
const SAME_METHODS: ReadonlySet<string> = new Set(['duplicate', 'duplicate_deep', 'filter', 'slice']);

/** The type `step` gives on a container: `[]`, `[in]` or a method's name. */
function containerStep(container: string, step: string): string | undefined {
  const types = typeArguments(container);
  const isArray = container.startsWith('Array');
  const item = types[types.length - 1];
  if (SAME_METHODS.has(step)) return container;
  if (step === '[in]') return types[0];
  if (step === '[]' || ITEM_METHODS.has(step)) return item;
  if (!isArray && step === 'values') return `Array[${item}]`;
  return !isArray && step === 'keys' ? `Array[${types[0]}]` : undefined;
}

/**
 * What a type path (`typePath` in the extractor) is, seen from `ref`, by what
 * is declared: never by a member's name alone. `inherited` is false all the way
 * for finding a base class, which must not look in base classes.
 */
function arrive(written: string, ref: UnresolvedRef, ctx: ResolutionContext, inherited = true, depth = 0): Arrival | undefined {
  if (depth > MAX_TYPE_DEPTH || --pathsLeft < 0) return undefined;
  const end = rootLength(written);
  let at = rootOf(written.slice(0, end), ref, ctx, inherited, depth);
  for (const step of written.slice(end).match(/\[(?:in)?\]|\.\w+(?:\(\))?/g) ?? []) {
    if (!at) return undefined;
    const name = /\w+/.exec(step)?.[0] ?? '';
    const isCall = step.endsWith('()');
    if ('container' in at) {
      const type: string | undefined = step.startsWith('[') ? containerStep(at.container, step) : isCall ? containerStep(at.container, name) : undefined;
      at = type === undefined ? undefined : arrive(type, at.from, ctx, inherited, depth + 1);
    } else if ('scene' in at) {
      at = step === '.instantiate()' ? arriveAt(sceneClass(at.scene, ctx)) : undefined;
    } else if (step.startsWith('[')) {
      return undefined;
    } else if (isCall) {
      const method = memberOf(at.cls, name, isMethod, ref, ctx, inherited);
      const type = method && /\) -> (.+)$/.exec(method.signature ?? '')?.[1];
      at = type ? arrive(type, writtenBy(method!, ref), ctx, inherited, depth + 1) : undefined;
    } else {
      at = memberType(at.cls, name, ref, ctx, inherited, depth);
    }
  }
  return at;
}

/** An inner class of `cls`, or what its binding of that name holds, inherited or not. */
function memberType(cls: Node, name: string, ref: UnresolvedRef, ctx: ResolutionContext, inherited: boolean, depth: number): Arrival | undefined {
  const inner = classAt(cls.filePath, `${cls.qualifiedName}::${name}`, ctx);
  const member = inner ?? memberOf(cls, name, isTyped, ref, ctx, inherited);
  return member && typeOf(member, ref, ctx, inherited, depth);
}

const isTyped = (n: Node): boolean => isBinding(n) || n.kind === 'class';

function typeOf(member: Node, ref: UnresolvedRef, ctx: ResolutionContext, inherited: boolean, depth: number): Arrival | undefined {
  return member.kind === 'class' ? { cls: member } : heldBy(member, ref, ctx, inherited, depth);
}

function heldBy(binding: Node, ref: UnresolvedRef, ctx: ResolutionContext, inherited: boolean, depth: number): Arrival | undefined {
  return binding.returnType ? arrive(binding.returnType, writtenBy(binding, ref), ctx, inherited, depth + 1) : undefined;
}

/** The script on the root of a scene. */
function sceneClass(scene: string, ctx: ResolutionContext): Node | undefined {
  const root = sceneIndexOf(ctx).rootOfScene.get(scene);
  const script = root && scriptAt(root, scene, ctx);
  return script ? scriptClass(script, ctx) : undefined;
}

/** The one class the script's own scenes run at a `$::Panel::Label`; none when they differ. */
function sceneNodeClass(written: string, ref: UnresolvedRef, ctx: ResolutionContext): Node | undefined {
  const scripts = new Set<string | null>();
  for (const node of nodesOfOwnScenes(written, ref, ctx)) {
    scripts.add(node.returnType ? scriptAt(node.returnType, node.filePath, ctx) : null);
  }
  const [script] = scripts;
  return scripts.size === 1 && script ? scriptClass(script, ctx) : undefined;
}

function rootOf(name: string, ref: UnresolvedRef, ctx: ResolutionContext, inherited: boolean, depth: number): Arrival | undefined {
  if (name === 'self') return arriveAt(ownerOf(ref, ctx));
  if (name === 'super') {
    const own = ownerOf(ref, ctx);
    return arriveAt(own && inherited ? parentOf(own, ref, ctx) : undefined);
  }
  if (name.startsWith(SCENE_PATH_PREFIX)) return arriveAt(sceneNodeClass(name, ref, ctx));
  if (/^(?:Array|Dictionary)\[/.test(name)) return { container: name, from: ref };
  if (name.startsWith('(')) {
    const inner = name.slice(1, -1);
    const between = outsideBrackets(inner, 0, (at) => at === '|' || at === '&');
    const first = arrive(inner.slice(0, between), ref, ctx, inherited, depth + 1);
    // One arm usually settles it.
    if (inner[between] === '|' ? first : !first) return first;
    const second = arrive(inner.slice(between + 1), ref, ctx, inherited, depth + 1);
    if (inner[between] === '|') return second;
    return first && second && 'cls' in first && 'cls' in second && first.cls.id === second.cls.id ? first : undefined;
  }
  if (name.includes('/') || /\.(?:gd|tscn)$/.test(name)) { // a `uid://` too
    const file = gdscriptPath(name, ref.filePath, ctx);
    return file?.endsWith('.tscn') ? { scene: file } : arriveAt(file ? scriptClass(file, ctx) : undefined);
  }
  // A class sees its own bindings and inner classes, then its bases', then each
  // outer class's constants and inner classes with that one's bases': never an
  // outer class's instance fields. Finding a base must not look in bases.
  const own = ownerOf(ref, ctx);
  for (let scope = own; scope; scope = classAt(ref.filePath, outerName(scope.qualifiedName), ctx)) {
    const inner = classAt(ref.filePath, `${scope.qualifiedName}::${name}`, ctx);
    if (inner) return { cls: inner };
    // A script without class_name has no name: its node's is only its file's.
    if (scope.name === name && (scope.qualifiedName.includes('::') || scope.isExported)) return { cls: scope };
    const inView = (n: Node): boolean => n.kind === 'constant' || n.kind === 'class' || (isBinding(n) && scope === own);
    const member = nodesAt(ref.filePath, `${scope.qualifiedName}::${name}`, ctx).find(inView)
      ?? (inherited ? memberOf(parentOf(scope, ref, ctx), name, inView, ref, ctx) : undefined);
    if (member) return typeOf(member, ref, ctx, inherited, depth);
    if (pathsLeft < 0) return undefined; // a base not read to its end may declare it
  }
  const autoload = autoloadsOf(projectDir(ref.filePath, ctx), ctx).get(name);
  if (autoload !== undefined) {
    const file = autoloadScript(autoload, ref, ctx);
    return arriveAt(file ? scriptClass(file, ctx) : undefined);
  }
  const classes = ctx.getNodesByName(name).filter((n) => n.language === 'gdscript' && n.kind === 'class' && n.isExported &&
    projectDir(n.filePath, ctx) === projectDir(ref.filePath, ctx));
  return classes.length === 1 ? { cls: classes[0]! } : undefined;
}

/** The class a name, a script path or a longer type path is. */
function classNamed(written: string, ref: UnresolvedRef, ctx: ResolutionContext, inherited = true): Node | undefined {
  const at = arrive(written, ref, ctx, inherited);
  return at && 'cls' in at ? at.cls : undefined;
}

function parentOf(cls: Node, ref: UnresolvedRef, ctx: ResolutionContext): Node | undefined {
  const written = cls.signature?.replace(/^extends\s+/, '').trim();
  if (!written) return undefined;
  const literal = /^(["'])(.*?)\1(.*)$/.exec(written);
  return classNamed(literal ? literal[2]! + literal[3]!.trim() : written, writtenBy(cls, ref), ctx, false);
}

/** The one member of that name `cls` or its nearest base has; none when it is declared twice. */
function memberOf(cls: Node | undefined, name: string, isWanted: (n: Node) => boolean, ref: UnresolvedRef, ctx: ResolutionContext, inherited = true): Node | undefined {
  const seen = new Set<string>();
  for (let at = cls; at && !seen.has(at.id) && seen.size < 32; at = inherited ? parentOf(at, ref, ctx) : undefined) {
    seen.add(at.id);
    const members = nodesAt(at.filePath, `${at.qualifiedName}::${name}`, ctx).filter(isWanted);
    if (members.length > 0) return members.length === 1 ? members[0] : undefined;
  }
  return undefined;
}

/** What a signal reference does with its signal, from the name the extractor filed it under. */
export function signalUseOf(referenceName: unknown): 'emit' | 'connect' | null {
  if (typeof referenceName !== 'string') return null;
  return referenceName.endsWith('.emit') ? 'emit' : referenceName.endsWith('.connect') ? 'connect' : null;
}

/**
 * The scene nodes a `$::Panel::Label` reference names, at that path below any
 * node. The scenes the script is attached to know the path; any other scene only
 * has a node of that name, so it answers only when it is the one there is.
 */
function nodesAtScenePath(ref: UnresolvedRef, ctx: ResolutionContext): Node[] {
  const attached = nodesOfOwnScenes(ref.referenceName, ref, ctx);
  if (attached.length > 0) return attached.sort((a, b) => a.filePath.localeCompare(b.filePath));
  const wanted = scenePathWritten(ref.referenceName);
  const elsewhere = sceneIndexOf(ctx).atPathInProject.get(projectDir(ref.filePath, ctx))?.get(wanted) ?? [];
  return elsewhere.length === 1 ? elsewhere : [];
}

function scenePathWritten(name: string): string {
  return name.slice(SCENE_PATH_PREFIX.length).split('::').join('/');
}

/** The nodes at a `$::Panel::Label` of the scenes the script is attached to. */
function nodesOfOwnScenes(name: string, ref: UnresolvedRef, ctx: ResolutionContext): Node[] {
  const index = sceneIndexOf(ctx);
  const wanted = scenePathWritten(name);
  return (index.scenesOfScript.get(ref.filePath) ?? []).flatMap((scene) => index.atPathInScene.get(scene)?.get(wanted) ?? []);
}

function resolved(ref: UnresolvedRef, targets: Node[]): ResolvedRef | null {
  const [first, ...rest] = targets;
  if (!first) return null;
  return {
    original: ref, targetNodeId: first.id, confidence: 1, resolvedBy: 'exact-match',
    ...(rest.length > 0 ? { alsoTargets: rest.map((n) => ({ targetNodeId: n.id })) } : {}),
  };
}

function fileNodeAt(specifier: string, ref: UnresolvedRef, ctx: ResolutionContext): ResolvedRef | null {
  const file = gdscriptPath(specifier, ref.filePath, ctx);
  return resolved(ref, file ? ctx.getNodesInFile(file).filter((n) => n.kind === 'file') : []);
}

function matchScopedReference(ref: UnresolvedRef, ctx: ResolutionContext): ResolvedRef | null {
  if (ref.referenceKind === 'imports') return fileNodeAt(ref.referenceName, ref, ctx);
  if (ref.referenceKind === 'extends' || ref.referenceKind === 'instantiates') {
    const cls = classNamed(ref.referenceName, ref, ctx);
    return resolved(ref, cls ? [cls] : []);
  }
  if (ref.referenceKind === 'references' && ref.referenceName.startsWith(SCENE_PATH_PREFIX)) {
    return resolved(ref, nodesAtScenePath(ref, ctx));
  }
  const use = ref.referenceKind === 'references' ? signalUseOf(ref.referenceName) : null;
  // No other `references` is filed from a script.
  if (ref.referenceKind === 'references' && !use) return null;
  const written = use ? ref.referenceName.slice(0, -(use.length + 1)) : ref.referenceName;
  const dot = written.lastIndexOf('.');
  const receiver = dot < 0 ? 'self' : written.slice(0, dot);
  const name = written.slice(dot + 1);
  const target = memberOf(classNamed(receiver, ref, ctx), name, use ? isSignal : isMethod, ref, ctx);
  return resolved(ref, target ? [target] : []);
}

/** A scene's `[connection]` handler, a `res://` path, or a resource's `script_class`. */
function matchSceneReference(ref: UnresolvedRef, ctx: ResolutionContext): ResolvedRef | null | undefined {
  if (ref.referenceKind === 'calls') {
    const at = ref.referenceName.lastIndexOf('::');
    const script = at > 0 ? scriptAt(ref.referenceName.slice(0, at), ref.filePath, ctx) : null;
    const target = script ? memberOf(scriptClass(script, ctx), ref.referenceName.slice(at + 2), isMethod, ref, ctx) : undefined;
    return resolved(ref, target ? [target] : []);
  }
  if (ref.referenceKind !== 'references') return undefined;
  if (ref.referenceName.startsWith('res://')) return fileNodeAt(ref.referenceName, ref, ctx);
  const cls = classNamed(ref.referenceName, ref, ctx);
  return resolved(ref, cls ? [cls] : []);
}

/** The reference kinds a script's own scope answers. */
const GDSCRIPT_SCOPED_KINDS: ReadonlySet<ReferenceKind> = new Set<ReferenceKind>([
  'calls', 'references', 'function_ref', 'imports', 'extends', 'instantiates',
]);

/**
 * What a Godot reference resolves to, null for nothing, undefined when it isn't
 * one this file answers and the shared strategies should look at it.
 */
export function matchGodotReference(ref: UnresolvedRef, ctx: ResolutionContext): ResolvedRef | null | undefined {
  pathsLeft = MAX_TYPE_PATHS;
  if (ref.language === 'godot_resource') return matchSceneReference(ref, ctx);
  if (ref.language !== 'gdscript') return undefined;
  // `@abstract`, `@export`, `@onready`: GDScript has no annotations of a
  // project's own, so a method called `abstract` is never what one means.
  if (ref.referenceKind === 'decorates') return null;
  return GDSCRIPT_SCOPED_KINDS.has(ref.referenceKind) ? matchScopedReference(ref, ctx) : undefined;
}
