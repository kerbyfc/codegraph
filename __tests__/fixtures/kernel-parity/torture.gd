@tool
@icon("res://icons/player.svg")
class_name Player extends "res://actors/actor.gd"
## The player: every shape the GDScript walker reads.
## A second doc line.

signal hit(damage: int, source: Node)
signal died
signal state_changed(from, to)

const Bullet = preload("res://bullet.gd")
const Effects := preload("res://effects/effects.tscn")
const EMPTY = preload("")
const MAX_HP: int = 10
const Typed: Script = load("res://typed.gd")
const Spawner = Bullet.new()
const DIRS = [Vector2.UP, Vector2.DOWN]

enum State { IDLE, RUN = 2, JUMP = RUN + 1 }
enum { ANON_A, ANON_B }
enum Flags {
	# a comment inside the enum
	ONE = 1 << 0,
	TWO = 1 << 1,
}

@export var speed: float = 10.0
@export_range(0, 100) var health := 50
@onready var label: Label = $Panel/Label
@onready var unique = %UniqueNode
@onready var quoted = $"Path With Spaces/Child"
@onready var parent_label = get_node("../Sibling/Label")
var hp: int = 3: set = _set_hp, get = _get_hp
var mana := 5:
	set(value):
		mana = clamp(value, 0, MAX_HP)
		mana_changed.emit(mana)
	get:
		return compute_mana()
static var count := 0
var weapon = Bullet.new()
var target: Node2D
var items: Array[Bullet] = []
var callback := func(x): return x * 2
var named_lambda = func helper(a, b):
	return add(a, b)
var é_unicode = "naïve 😀"
var multi = [
	1,
	2,
]

# A plain comment doc
@rpc("any_peer", "call_local")
func _ready() -> void:
	hit.connect(_on_hit)
	died.connect(self._on_died)
	state_changed.connect(_on_state.bind(1))
	connect("died", self, "_on_died_godot3")
	connect("hit", Callable(self, "_on_hit_callable"))
	self.connect("died", _on_died_self)
	target.died.connect(_on_target_died)
	target.hit.emit(3, self)
	emit_signal("died")
	emit_signal("hit", 1, self)
	self.emit_signal("state_changed", 0, 1)
	target.emit_signal("died")
	target.connect("hit", self, "_on_target_hit")
	target.connect("died", _on_target_died, CONNECT_ONE_SHOT)
	target.connect("died", _on_target_died, 4)
	died.connect(_on_died, Object.CONNECT_DEFERRED)
	get_tree().create_timer(1.0).timeout.connect(_on_timeout)
	$Panel/Button.pressed.connect(_on_button)
	var b = Bullet.new()
	b.fire(1)
	weapon.reload()
	self.queue_free()
	super()
	super._ready()
	var f = func(x): return helper2(x)
	get_node("A/B").show()
	get_node_or_null("./C")
	has_node("%D")
	var label2 = $"E/F"
	Autoload.do_thing()
	GameState.score += 1
	_changed.call_deferred()
	call_deferred("method_by_name")
	rpc("remote_method")
	sync_state.rpc(1)
	sync_state.rpc_id(1, 2)
	target.sync_state.rpc(3)
	var effect = Effects.instantiate()
	var loaded = load("res://scenes/level.tscn").instantiate()
	for item in items:
		item.fire(2)
	for i: int in range(3):
		i.abs()
	for child in get_children():
		child.queue_free()
	var arr: Array[Bullet] = []
	for x in arr:
		x.fire(3)
	match State.IDLE:
		State.IDLE:
			idle()
		_:
			pass
	if speed > 0:
		move(speed)
	while false:
		tick()
	await get_tree().process_frame
	return

static func make(a: int, b := 2, c: Bullet = null) -> Player:
	var p = Player.new()
	a.foo()
	c.fire(4)
	return p

func _set_hp(value: int) -> void:
	hp = value
	hit.emit(value, null)

func _get_hp() -> int:
	return hp

func with_nested() -> void:
	# A nested function's doc
	@warning_ignore("unused")
	func inner_fn():
		inner_call()
	## A body class's doc
	@some_annotation
	@other_annotation("x")
	class BodyClass:
		var body_field = 1
		func body_method():
			body_call()
	after_nested()

func long_chain():
	a.b.c.d()
	a().b()
	a[0].b()
	self.x.y()

func multiline_signature(
		first: int,
		second: String = "x"
) -> Dictionary:
	return {}

## Inner class doc
@abstract
class Inner extends Node:
	const INNER_CONST = preload("res://inner.gd")
	signal inner_signal
	var x = 1
	func foo():
		bar()
		x.baz()
		INNER_CONST.new()
		speed.inner()
	class Deeper:
		extends RefCounted
		func deep():
			super()
			INNER_CONST.deep_call()

class Typed2:
	pass

# StringName literals and calls that name their method in a string
func string_names() -> void:
	connect(&"hit", _on_hit_sn)
	emit_signal(&"died")
	emit_signal(&'hit', 2, self)
	self.connect(&"state_changed", _on_state_sn)
	self.emit_signal(&"state_changed", 0, 1)
	target.emit_signal(&"hit", 1)
	target.connect(&"died", self, &"_on_died_sn")
	connect(&"died", Callable(self, &"_on_died_callable_sn"))
	hit.connect(_on_hit_sn.bind(&"tag"))
	get_node(&"A/B")
	call("bare_by_string")
	call(&"bare_by_string_name")
	target.call("method_by_string")
	target.call(&"method_by_string_name", 1)
	self.call_deferred("deferred_by_string")
	weapon.call_deferred(&"deferred_by_string_name")
	_changed.call()
	get_node(^"Panel/Label")
	get_node_or_null(^"Panel/%Unique")
	has_node(^'../Sibling')
	emit_signal(^"died")
	call(^"bare_by_node_path")
	target.call(^"method_by_node_path")
	connect(&'hit', _on_hit_sn)
	target.emit_signal(&'died')
	var handler := Callable(self, &"_on_hit_sn")
	hit.connect(Callable(self, &'_on_died_sn'))


# Type paths: what a receiver says it is, through members, calls and items.
@onready var hud: CanvasLayer = $HUD
@onready var panel: Panel = get_node("HUD/Panel")
var maker: Object = Bullet.new()
var by_uid: PackedScene = preload("uid://b1x2y3")
var icon: Texture2D = preload("res://icon.png")
var scene_made := preload("res://bullet.tscn").instantiate()
var guns: Array[Gun] = []
var by_name: Dictionary[StringName, Gun] = {}
var loops := loops.next


func type_paths(game: Game, body: Node, flag := true) -> Gun:
	game.sim.upgrades.level()
	var sim := game.sim
	sim.light()
	var made := make_gun(1)
	made.fire()
	make_gun(2).fire()
	self.make_gun(3).barrel.clean()
	(body as Gun).fire()
	var cast := body as Guns.Heavy
	cast.fire()
	(await game.next_gun()).fire()
	guns[0].fire()
	guns.back().fire()
	by_name[&"x"].fire()
	game.shops[1].stock.sort()
	for gun in guns:
		gun.fire()
	for gun in game.guns_of(self):
		gun.fire()
	for key in by_name:
		key.length()
	if body is Gun and flag:
		body.fire()
	elif (body is Shop) && flag:
		body.open()
	else:
		body.other()
	if body is not Gun:
		body.nope()
	if flag or body is Gun:
		body.nope()
	if body is Gun and body.fire():
		pass
	var either := make_gun(4) if flag else null
	either.fire()
	var both := game.sim if flag else Sim.new()
	both.light()
	$HUD/Score.add(1)
	%Unique.show_it()
	hud.refresh()
	maker.fire()
	loops.spin()
	game . sim \
		.light()
	game.a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p.q.r.s.t.u.v.w.x.y.z.a1.b1.c1.d1.e1.f1.g1.h1.i1.j1.k1.l1.m1.n1.o1.p1.q1.r1.s1.t1.u1.v1.w1.x1.y1.z1.a2.b2.c2.d2.e2.f2.g2.h2.i2.j2.k2.l2.m2.n2.o2.p2.q2.r2.s2.t2.u2.v2.too_long()
	return made


func handed_on(other: Gun, sort_by) -> Array:
	var undo := UndoRedo.new()
	undo.add_do_method(handed_on.bind(other))
	undo.add_undo_method(type_paths)
	undo.add_undo_method(self.type_paths)
	undo.add_undo_method(other.fire.bind(1))
	undo.add_undo_method(sort_by)
	other.fired.connect(other.reload)
	other.fired.connect(other.barrel.clean.bind(2))
	other.fired.connect(func(gun: Gun): gun.fire())
	other.barrel.hot.emit()
	call_deferred("type_paths")
	other.call_deferred("fire")
	other.rpc_id(1, "fire")
	other.fire.rpc_id(1, "loud")
	other.fire.callv([1])
	var table := {"a": handed_on, "b": [type_paths]}
	table.b = type_paths
	return [Callable(other, "fire"), Callable(self, "handed_on")]


# What a binding may come to hold, and names that hide a method.
var kept = Bullet.new()
var swapped = Bullet.new()
var emptied = Bullet.new()
var outside = Bullet.new()
var swapped_node: Node2D = $HUD
@onready var node_kept := $HUD/Panel


func reassigned(fallback = Bullet.new(), typed := Bullet.new(), weapon_or: Gun = null):
	swapped = Shop.new()
	emptied = null
	self.outside = Shop.new()
	swapped_node = $HUD/Score
	kept.fire()
	swapped.fire()
	emptied.fire()
	outside.fire()
	swapped_node.fire()
	node_kept.fire()
	fallback.fire()
	typed.fire()
	var one = Bullet.new()
	one.fire()
	one = Shop.new()
	var two := make_gun(1)
	two.fire()
	two = make_gun(2)
	var three = Bullet.new()
	three.fire()


func hidden(handed_on: Gun, type_paths = null):
	handed_on.call_deferred("fire")
	type_paths.call("fire")
	reassigned.call_deferred("x")
	var keys = {hidden = 1, "a": hidden, hidden: 2}
	var bound = [Callable(handed_on, "fire").bind(1), Callable(self, "hidden").bind(keys)]
	return bound
