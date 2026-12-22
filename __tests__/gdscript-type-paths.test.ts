/**
 * What a GDScript receiver is, followed through declared types only: members,
 * calls, items, casts, checks and scene nodes. Each project has a second class
 * with the same method names, so a guess by name would show as a wrong edge.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const open: CodeGraph[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const graph of open.splice(0)) graph.destroy();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function write(dir: string, files: Record<string, string>): void {
  for (const [file, source] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), `${source}\n`);
  }
}

async function indexIn(dir: string): Promise<CodeGraph> {
  const graph = CodeGraph.initSync(dir, { silent: true });
  open.push(graph);
  await graph.indexAll();
  return graph;
}

async function index(files: Record<string, string>): Promise<{ graph: CodeGraph; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-gdscript-types-'));
  dirs.push(dir);
  write(dir, { 'project.godot': '[application]', ...files });
  return { graph: await indexIn(dir), dir };
}

/** The methods and functions `from` reaches, as `file:name`. */
function reached(graph: CodeGraph, from: string, kinds = `'calls'`): string[] {
  return (graph as any).db.db.prepare(
    `SELECT DISTINCT t.file_path || ':' || t.name x FROM edges e JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
     WHERE e.kind IN (${kinds}) AND s.file_path || ':' || s.name = ? ORDER BY 1`
  ).all(from).map((r: any) => r.x);
}

/** A game whose classes all have the methods of a decoy. */
const GAME = {
  'gun.gd': [
    'class_name Gun', 'extends Node2D', 'signal fired', 'var barrel: Barrel',
    'func fire():', '\tpass', 'func reload():', '\tpass',
  ].join('\n'),
  'barrel.gd': 'class_name Barrel\nextends Node2D\nfunc clean():\n\tpass',
  'shop.gd': [
    'class_name Shop', 'extends Node', 'var stock: Array[Gun] = []', 'var by_name: Dictionary[StringName, Gun] = {}',
    'func best() -> Gun:', '\treturn stock[0]', 'func all() -> Array[Gun]:', '\treturn stock', 'func anything():', '\treturn stock[0]',
  ].join('\n'),
  'decoy.gd': 'class_name Decoy\nextends Node\nfunc fire():\n\tpass\nfunc reload():\n\tpass\nfunc clean():\n\tpass\nfunc best():\n\tpass',
};

/** What `run(shop: Shop, node: Node, flag)` with this body reaches in the game. */
async function run(body: string[], fields: string[] = [], files: Record<string, string> = {}, kinds?: string): Promise<string[]> {
  const { graph } = await index({
    ...GAME,
    ...files,
    'main.gd': ['extends Node', ...fields, 'func run(shop: Shop, node: Node, flag):', ...body.map((l) => `\t${l}`)].join('\n'),
  });
  return reached(graph, 'main.gd:run', kinds);
}

describe('a receiver reached through declared types', () => {
  it.each([
    ['a field of a field', ['shop.best().barrel.clean()'], ['barrel.gd:clean', 'shop.gd:best']],
    ['a local without a type, from a method', ['var gun := shop.best()', 'gun.fire()'], ['gun.gd:fire', 'shop.gd:best']],
    ['a local without a type, from a field', ['var barrel = Gun.new().barrel', 'barrel.clean()'], ['barrel.gd:clean']],
    ['an item of a typed array', ['shop.stock[0].fire()'], ['gun.gd:fire']],
    ['a value of a typed dictionary', ['shop.by_name[&"a"].fire()'], ['gun.gd:fire']],
    ['a loop over a field', ['for gun in shop.stock:', '\tgun.fire()'], ['gun.gd:fire']],
    ['a loop over what a method gives', ['for gun in shop.all():', '\tgun.fire()'], ['gun.gd:fire', 'shop.gd:all']],
    ['a method of the array that gives an item', ['shop.stock.pop_back().fire()'], ['gun.gd:fire']],
    ['a cast', ['(node as Gun).fire()'], ['gun.gd:fire']],
    ['a local holding a cast', ['var gun := node as Gun', 'gun.fire()'], ['gun.gd:fire']],
    ['an awaited call', ['(await shop.best()).fire()'], ['gun.gd:fire', 'shop.gd:best']],
    ['either arm of a conditional, when they agree', ['var gun = shop.best() if flag else null', 'gun.fire()'], ['gun.gd:fire', 'shop.gd:best']],
  ])('%s', async (_, body, expected) => {
    expect(await run(body)).toEqual(expected);
  });

  it.each([
    ['a method without a return type', ['shop.anything().fire()'], ['shop.gd:anything']],
    ['a key of a dictionary', ['for key in shop.by_name:', '\tkey.fire()'], []],
    ['arms that differ', ['var it = Gun.new() if flag else Decoy.new()', 'it.fire()'], []],
    ['an untyped parameter', ['flag.fire()'], []],
    ['a field the class has not', ['shop.missing.fire()'], []],
    ['an engine type', ['node.fire()'], []],
    ['a variable without a type that gets another value', ['var it = shop.best()', 'it = Decoy.new()', 'it.fire()'], ['shop.gd:best']],
  ])('has no edge from %s', async (_, body, expected) => {
    expect(await run(body)).toEqual(expected);
  });

  it('reads a field without a type by its value while the script assigns it no other', async () => {
    const fields = ['var gun = Gun.new()', 'var other = Gun.new()', 'var hand: Node = Gun.new()'];
    expect(await run(['gun.fire()', 'gun = null'], fields)).toEqual(['gun.gd:fire']);
    expect(await run(['other.fire()', 'self.other = Decoy.new()'], fields)).toEqual([]);
    expect(await run(['hand.fire()', 'hand = Decoy.new()'], fields)).toEqual([]);
  });

  it('does not take a default value for what a parameter gets', async () => {
    const { graph } = await index({ ...GAME, 'main.gd': 'extends Node\nfunc run(gun = Gun.new()):\n\tgun.fire()\nfunc typed(gun := Gun.new()):\n\tgun.fire()' });
    expect(reached(graph, 'main.gd:run')).toEqual([]);
    expect(reached(graph, 'main.gd:typed')).toEqual(['gun.gd:fire']);
  });

  it('takes a constant of a base before a class or autoload of its name', async () => {
    const { graph } = await index({
      ...GAME,
      'project.godot': '[autoload]\nArms="*res://decoy.gd"',
      'base.gd': 'class_name Base\nextends Node\nconst Decoy = preload("res://gun.gd")\nconst Arms = preload("res://gun.gd")',
      'main.gd': 'extends Base\nfunc run():\n\tDecoy.new().fire()\nfunc arms():\n\tArms.new().fire()',
    });
    expect(reached(graph, 'main.gd:run')).toEqual(['gun.gd:fire']);
    expect(reached(graph, 'main.gd:arms')).toEqual(['gun.gd:fire']);
  });

  it("looks in a class's bases before the script around it, and in that one's bases before the global names", async () => {
    const { graph } = await index({
      ...GAME,
      'tools.gd': 'extends Node\nconst Decoy = preload("res://gun.gd")\nconst Tool = preload("res://gun.gd")\nvar held: Gun',
      'outer.gd': 'extends "res://tools.gd"\nclass Inner:\n\tfunc run():\n\t\tDecoy.new().fire()\n\tfunc field():\n\t\theld.fire()',
      'inner.gd': 'extends Node\nconst Tool = preload("res://decoy.gd")\nclass Inner extends "res://tools.gd":\n\tfunc run():\n\t\tTool.new().fire()',
    });
    expect(reached(graph, 'outer.gd:run')).toEqual(['gun.gd:fire']);
    // An instance field of the script around it is not in view.
    expect(reached(graph, 'outer.gd:field')).toEqual([]);
    expect(reached(graph, 'inner.gd:run')).toEqual(['gun.gd:fire']);
  });

  it('gives up on fields that open more paths at every step', async () => {
    // Three steps a field, forty fields deep: 3^40 paths without a bound.
    const chain = Array.from({ length: 40 }, (_, i) => `var f${i} := self.f${i + 1}.f${i + 1}.f${i + 1}`);
    const choice = Array.from({ length: 40 }, (_, i) => `var c${i} = self.c${i + 1} if x else self.d${i + 1}\nvar d${i} = self.c${i + 1}`);
    const { graph } = await index({
      'main.gd': ['class_name Main', 'extends Node', ...chain, 'var f40: Main', ...choice, 'var c40: Main', 'var d40: Main',
        'func go():', '\tpass', 'func run():', '\tself.f0.go()', '\tself.c0.go()', 'func near():', '\tself.f38.go()', '\tself.c38.go()'].join('\n'),
    });
    expect(reached(graph, 'main.gd:run')).toEqual([]);
    expect(reached(graph, 'main.gd:near')).toEqual(['main.gd:go']);
  });

  it('survives a binding that reads itself', async () => {
    expect(await run(['a.fire()', 'loop.fire()'], ['var a := b.x', 'var b := a.x', 'var loop := loop.next'])).toEqual([]);
  });

  it('survives a script that extends what its own constant holds', async () => {
    const { graph } = await index({
      'a.gd': 'extends B\nconst B = preload("res://b.gd")\nfunc go():\n\tself.m()',
      'b.gd': 'extends A\nconst A = preload("res://a.gd")\nfunc m():\n\tpass',
      'c.gd': 'extends C.D\nconst C = D\nconst D = C\nfunc go():\n\tC.m()',
    });
    expect(reached(graph, 'c.gd:go')).toEqual([]);
  });
});

describe('a type check', () => {
  it.each([
    ['its branch', ['if node is Gun:', '\tnode.fire()']],
    ['its elif branch', ['if flag:', '\tpass', 'elif node is Gun:', '\tnode.fire()']],
    ['its branch when joined by and', ['if flag and node is Gun:', '\tnode.fire()']],
    ['the right of its and', ['if node is Gun and node.fire():', '\tpass']],
  ])('gives the type in %s', async (_, body) => {
    expect(await run(body)).toEqual(['gun.gd:fire']);
  });

  it.each([
    ['the else branch', ['if node is Gun:', '\tpass', 'else:', '\tnode.fire()']],
    ['a branch joined by or', ['if flag or node is Gun:', '\tnode.fire()']],
    ['a negated branch', ['if node is not Gun:', '\tnode.fire()']],
    ['what comes after', ['if node is Gun:', '\tpass', 'node.fire()']],
  ])('gives nothing in %s', async (_, body) => {
    expect(await run(body)).toEqual([]);
  });
});

describe('a receiver from a scene', () => {
  const scene = [
    '[gd_scene format=3]',
    '[ext_resource type="Script" path="res://main.gd" id="1"]',
    '[ext_resource type="Script" path="res://gun.gd" id="2"]',
    '[node name="Main" type="Node"]', 'script = ExtResource("1")',
    '[node name="Hand" type="Node2D" parent="."]',
    '[node name="Gun" type="Node2D" parent="Hand"]', 'script = ExtResource("2")',
  ].join('\n');
  const gunScene = '[gd_scene format=3 uid="uid://cgun1"]\n[ext_resource type="Script" path="res://gun.gd" id="1"]\n[node name="Gun" type="Node2D"]\nscript = ExtResource("1")';

  it.each([
    ['a node path', ['$Hand/Gun.fire()'], []],
    ['get_node', ['get_node("Hand/Gun").fire()'], []],
    ['an @onready field without a type', ['gun.fire()'], ['@onready var gun = $Hand/Gun']],
    ['an @onready field with the engine class', ['gun.fire()'], ['@onready var gun: Node2D = $Hand/Gun']],
  ])('is the script on the node, by %s', async (_, body, fields) => {
    expect(await run(body, fields, { 'main.tscn': scene })).toEqual(['gun.gd:fire']);
  });

  it('is nothing for a node without a script', async () => {
    expect(await run(['$Hand.fire()'], [], { 'main.tscn': scene })).toEqual([]);
  });

  it.each([
    ['an instanced scene', ['var gun := preload("res://gun.tscn").instantiate()', 'gun.fire()'], []],
    ['an instanced scene held as a PackedScene', ['var gun = Made.instantiate()', 'gun.fire()'], ['const Made: PackedScene = preload("res://gun.tscn")']],
    ['an instanced scene with the engine class', ['gun.fire()'], ['var gun: Node2D = preload("res://gun.tscn").instantiate()']],
    ['a scene loaded by uid', ['preload("uid://cgun1").instantiate().fire()'], []],
  ])('is the root script of %s', async (_, body, fields) => {
    expect(await run(body, fields, { 'gun.tscn': gunScene })).toEqual(['gun.gd:fire']);
  });

  it('keeps the declared type of a loaded resource', async () => {
    expect(await run(['data.fire()'], ['var data: Gun = preload("res://data.tres")'], { 'data.tres': '[gd_resource type="Resource"]' })).toEqual(['gun.gd:fire']);
  });

  it('follows a uid autoload and a uid script, and no uid two files share', async () => {
    const { graph } = await index({
      ...GAME,
      'project.godot': '[autoload]\nArms="*uid://carms"\nTwice="*uid://ctwice"',
      'arms.gd': 'extends Node\nfunc arm():\n\tpass',
      'arms.gd.uid': 'uid://carms',
      'one.gd.uid': 'uid://ctwice',
      'one.gd': 'extends Node\nfunc arm():\n\tpass',
      'two.gd.uid': 'uid://ctwice',
      'two.gd': 'extends Node\nfunc arm():\n\tpass',
      'main.gd': 'extends Node\nconst Arms2 = preload("uid://carms")\nfunc run():\n\tArms.arm()\nfunc made():\n\tArms2.new().arm()\nfunc twice():\n\tTwice.arm()',
    });
    expect(reached(graph, 'main.gd:run')).toEqual(['arms.gd:arm']);
    expect(reached(graph, 'main.gd:made')).toEqual(['arms.gd:arm']);
    expect(reached(graph, 'main.gd:twice')).toEqual([]);
  });
});

describe('a method that is named or handed on', () => {
  it.each([
    ['call_deferred', 'shop.best().call_deferred("fire")'],
    ['call', 'shop.best().call(&"fire", 1)'],
    ['callv', 'shop.best().callv("fire", [])'],
    ['rpc_id', 'shop.best().rpc_id(1, "fire")'],
    ['a held callable', 'shop.best().fire.call_deferred("reload")'],
  ])('is called by %s', async (_, line) => {
    expect(await run([line])).toEqual(['gun.gd:fire', 'shop.gd:best']);
  });

  it('is referenced where it is a value', async () => {
    const { graph } = await index({
      ...GAME,
      'main.gd': [
        'extends Node', 'var gun: Gun', 'func undo():', '\tpass', 'func redo(n):', '\tpass', 'func other():', '\tpass', 'func shown():', '\tpass',
        'func run(undo_redo: UndoRedo, other):', '\tundo_redo.add_undo_method(undo)', '\tundo_redo.add_do_method(redo.bind(1))',
        '\tundo_redo.add_do_method(gun.fire.bind(1))', '\tvar steps = [self.shown, Callable(gun, "reload").bind(2)]', '\treturn other',
      ].join('\n'),
    });
    // `other` is the parameter there, not the method.
    expect(reached(graph, 'main.gd:run', `'references','calls'`)).toEqual(['gun.gd:fire', 'gun.gd:reload', 'main.gd:redo', 'main.gd:shown', 'main.gd:undo']);
  });

  it('is not what a local of its name or a key of a dictionary is', async () => {
    const { graph } = await index({
      ...GAME,
      'main.gd': 'extends Node\nfunc gun():\n\tpass\nfunc reload():\n\tpass\nfunc run(gun: Gun):\n\tgun.call_deferred("fire")\n\treturn {reload = 2}',
    });
    expect(reached(graph, 'main.gd:run', `'references','calls'`)).toEqual(['gun.gd:fire']);
  });

  it('handles a signal on another object', async () => {
    const { graph } = await index({
      ...GAME,
      'main.gd': 'extends Node\nvar gun: Gun\nfunc _ready():\n\tgun.fired.connect(gun.reload)\nfunc shoot():\n\tgun.fired.emit()',
    });
    expect(reached(graph, 'main.gd:shoot')).toEqual(['gun.gd:reload']);
  });
});

describe('an overridden method', () => {
  it('is joined to its overrides, and an engine callback is not', async () => {
    const { graph } = await index({
      'enemy.gd': 'class_name Enemy\nextends Node\nfunc _ready():\n\tpass\nfunc hurt():\n\tpass\nstatic func make():\n\tpass',
      'boss.gd': 'class_name Boss\nextends Enemy\nfunc _ready():\n\tpass\nfunc hurt():\n\tpass\nstatic func make():\n\tpass',
    });
    expect(reached(graph, 'enemy.gd:hurt')).toEqual(['boss.gd:hurt']);
    expect(reached(graph, 'enemy.gd:_ready')).toEqual([]);
    expect(reached(graph, 'enemy.gd:make')).toEqual(['boss.gd:make']);
  });
});

describe('a sync follows what a type path reads', () => {
  it('a member of a base that hides a class or an autoload, with a type or without', async () => {
    const base = 'class_name Base\nextends Node';
    const { graph, dir } = await index({
      ...GAME, 'project.godot': '[autoload]\nArms="*res://decoy.gd"', 'base.gd': base,
      'main.gd': 'extends Base\nfunc run():\n\tGun.new().fire()\nfunc arms():\n\tArms.fire()',
    });
    const both = () => [reached(graph, 'main.gd:run'), reached(graph, 'main.gd:arms')];
    expect(both()).toEqual([['gun.gd:fire'], ['decoy.gd:fire']]);
    write(dir, { 'base.gd': `${base}\nconst Gun = 3` });
    await graph.sync();
    expect(both()).toEqual([[], ['decoy.gd:fire']]);
    write(dir, { 'base.gd': `${base}\nvar Arms` });
    await graph.sync();
    expect(both()).toEqual([['gun.gd:fire'], []]);
  });

  it.each<[string, Record<string, string>, Record<string, string>]>([
    ['a member of a base that hides a constant around an inner class', {
      'base.gd': 'class_name Base\nextends Node',
      'main.gd': 'extends Node\nconst Arm = preload("res://gun.gd")\nclass Inner extends Base:\n\tfunc run():\n\t\tArm.new().fire()',
    }, { 'base.gd': 'class_name Base\nextends Node\nvar Arm' }],
    ['a member without a type that hides a typed one of its base', {
      'grand.gd': 'class_name Grand\nextends Node\nvar weapon: Gun', 'base.gd': 'class_name Base\nextends Grand',
      'main.gd': 'extends Node\nfunc run(base: Base):\n\tbase.weapon.fire()',
    }, { 'base.gd': 'class_name Base\nextends Grand\nvar weapon' }],
    ['a method without a return type that overrides one with it', {
      'base.gd': 'class_name Base\nextends Shop',
      'main.gd': 'extends Node\nfunc run(base: Base):\n\tbase.all()[0].fire()',
    }, { 'base.gd': 'class_name Base\nextends Shop\nfunc all():\n\treturn []' }],
    ['a node without a script where another scene has one with it', {
      'one.tscn': '[gd_scene format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[ext_resource type="Script" path="res://gun.gd" id="2"]\n[node name="One" type="Node"]\nscript = ExtResource("1")\n[node name="Arm" type="Node2D" parent="."]\nscript = ExtResource("2")',
      'two.tscn': '[gd_scene format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="Two" type="Node"]\nscript = ExtResource("1")',
      'main.gd': 'extends Node\nfunc run():\n\t$Arm.fire()',
    }, { 'two.tscn': '[gd_scene format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="Two" type="Node"]\nscript = ExtResource("1")\n[node name="Arm" type="Node2D" parent="."]' }],
  ])('%s', async (_, files, edit) => {
    const { graph, dir } = await index({ ...GAME, ...files });
    expect(reached(graph, 'main.gd:run')).toContain('gun.gd:fire');
    write(dir, edit);
    await graph.sync();
    expect(reached(graph, 'main.gd:run')).not.toContain('gun.gd:fire');
    // And the same as an index that starts from the edited files.
    expect(reached((await index({ ...GAME, ...files, ...edit })).graph, 'main.gd:run')).toEqual(reached(graph, 'main.gd:run'));
  });

  it('the uid of a scene and of a script', async () => {
    const scene = (uid: string) => `[gd_scene format=3 uid="${uid}"]\n[ext_resource type="Script" path="res://gun.gd" id="1"]\n[node name="Gun" type="Node2D"]\nscript = ExtResource("1")`;
    const { graph, dir } = await index({
      ...GAME, 'gun.tscn': scene('uid://cgun1'), 'gun.gd.uid': 'uid://cgun2',
      'main.gd': 'extends Node\nfunc run():\n\tpreload("uid://cgun1").instantiate().fire()\nfunc made():\n\tpreload("uid://cgun2").new().fire()',
    });
    expect(reached(graph, 'main.gd:run')).toEqual(['gun.gd:fire']);
    expect(reached(graph, 'main.gd:made')).toEqual(['gun.gd:fire']);
    write(dir, { 'gun.tscn': scene('uid://cother'), 'gun.gd.uid': 'uid://canother' });
    await graph.sync();
    expect(reached(graph, 'main.gd:run')).toEqual([]);
    expect(reached(graph, 'main.gd:made')).toEqual([]);
  });

  it.each([
    ['the return type of a method', { 'shop.gd': GAME['shop.gd'].replace('best() -> Gun', 'best() -> Decoy') }, ['decoy.gd:fire', 'shop.gd:best']],
    ['a return type taken away', { 'shop.gd': GAME['shop.gd'].replace('best() -> Gun', 'best()') }, ['shop.gd:best']],
    ['a method moved to a base', { 'gun.gd': 'class_name Gun\nextends Decoy' }, ['decoy.gd:fire', 'shop.gd:best']],
  ])('%s', async (_, change, expected) => {
    const { graph, dir } = await index({ ...GAME, 'main.gd': 'extends Node\nvar shop: Shop\nfunc run():\n\tshop.best().fire()' });
    expect(reached(graph, 'main.gd:run')).toEqual(['gun.gd:fire', 'shop.gd:best']);
    write(dir, change);
    await graph.sync();
    expect(reached(graph, 'main.gd:run')).toEqual(expected);
    write(dir, GAME);
    await graph.sync();
    expect(reached(graph, 'main.gd:run')).toEqual(['gun.gd:fire', 'shop.gd:best']);
  });
});
