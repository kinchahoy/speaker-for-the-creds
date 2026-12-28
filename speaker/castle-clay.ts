// The clay castle, behind the moon at /_speaker/clay: the set, the characters, and how castle-beats.ts moves them.
// A floor of -99 tells the kit a piece stands on nothing, so it bakes no ground shade into it.
// Sent to the browser on that page only, so `clay` may use nothing from outside itself but its arguments.
import type { SceneContext, SceneMeta } from 'claymation/stage'
import type { Mesh, MeshStandardMaterial, Object3D } from 'three'
import type { PieceOptions, Shape } from 'claymation/kit'
import { type Beats, story } from './castle-beats.ts'

// At exactly 12 poses a second each pose is due on a screen refresh, and Chrome's rounded frame times then hold some
// poses for 4 refreshes and others for 6. A rate just under 12 keeps nearly every pose up for 5.
export const meta: SceneMeta = {
  fps: story.fps - 0.02,
  seconds: story.seconds,
  still: story.still,
  light: [0xbfb0ff, 1.5, [-2.4, 4.4, 4.2], 0x8f7be0, 0x6a3f6e, 1.5, 0x9fb8ff, 1.2, 1.15],
  set: { backdrop: 0x1a1236, size: 9, pool: 0 },
  lens: { focus: 0.45, band: 0.3, blur: 1.6, vignette: 0.25 },
}

export function clay({ THREE, kit, scene, camera, set, aspect }: SceneContext, beats: Beats) {
  const { sd, op, piece } = kit
  const { sin, PI, min, max, abs, round, floor } = Math
  const fit = (a: number) =>
    kit.frame(camera, a, { target: [0, 1.72, 0], dir: [0, 0.3, 1], width: 7.7, height: 4.8, fov: 28 })
  fit(aspect)
  set.backdrop.visible = false
  scene.background = new THREE.Color(0x120b28)

  // A piece of clay. Its box is centered on x and z: [half width, bottom, top, half depth].
  let seed = 1
  const model = (f: Shape, [w, y0, y1, d]: number[], color: number, detail = 48, more: PieceOptions = {}) =>
    piece(f, [-w, y0, -d, w, y1, d], color, { seed: ++seed, detail, floor: -99, ...more })
  const group = (...children: Object3D[]) => new THREE.Group().add(...children)
  const place = <T extends Object3D>(thing: T, x: number, y: number, z: number, parent: Object3D = scene) => {
    thing.position.set(x, y, z)
    parent.add(thing)
    return thing
  }
  const plainColor = (color: number) => new THREE.MeshBasicMaterial({ color, toneMapped: false })
  const light = (radius: number, color: number) =>
    new THREE.Mesh(new THREE.SphereGeometry(radius, 16, 12), plainColor(color))
  const flat = (w: number, h: number, color: number) => new THREE.Mesh(new THREE.PlaneGeometry(w, h), plainColor(color))
  const shine = <T extends Mesh>(mesh: T, color: number, strength = 1) => {
    Object.assign(mesh.material, { emissive: new THREE.Color(color), emissiveIntensity: strength })
    return mesh
  }
  const mix = (a: number, b: number, p: number) => a + (b - a) * p
  const pair = [-1, 1]

  // The room: a stone wall with a window and three doorways, and a tiled floor.
  const wallZ = -1.6
  const doors = [0x2fd3ea, 0xf0455c, 0x5fd84f].map((color, i) => ({ x: 1.75 + i, color }))
  const arch = (x: number, y: number, half: number, rise: number): Shape =>
    op.union(
      sd.box(x, y + rise / 2, 0, half, rise / 2, 1, 0.02),
      op.move(op.rotateX(sd.cylinder(0, 0, 0, half, 1, 0.02), PI / 2), x, y + rise, 0),
    )
  // How deep in the joint between two stones a point is, from 0 to 1.
  const joint = (u: number, v: number, w: number, h: number) => {
    const across = u / w + (floor(v / h) % 2) / 2
    return max(0, 1 - min(abs(v / h - round(v / h)) * h, abs(across - round(across)) * w) / 0.07)
  }
  const mortar = (stone: number, dark: number, depth: number) =>
    new THREE.Color(stone).lerp(new THREE.Color(dark), depth)
  const holes = op.union(arch(0.55, 1.75, 0.72, 1.15), ...doors.map((d) => arch(d.x, -0.2, 0.36, 1.5)))
  const wall: Shape = (x, y, z) =>
    max(sd.box(0, 2.3, 0, 5.4, 2.6, 0.16, 0.05)(x, y, z) + 0.05 * joint(x, y, 0.95, 0.46), -holes(x, y, z))
  const ground: Shape = (x, y, z) => sd.box(0, -0.15, 0, 5.4, 0.15, 3.4, 0.04)(x, y, z) + 0.04 * joint(x, z, 1.15, 0.8)
  const stone = (x: number, y: number) => mortar(0x6a54b4, 0x3a2a78, joint(x, y, 0.95, 0.46))
  const tile = (x: number, _y: number, z: number) => mortar(0x57439c, 0x2c1f60, joint(x, z, 1.15, 0.8))
  place(model(wall, [5.3, -0.1, 4.7, 0.25], 0x6a54b4, 26, { paint: stone }), 0, 0, wallZ)
  place(model(ground, [5.3, -0.2, 0.08, 3.4], 0x57439c, 24, { paint: tile }), 0, 0, 0)

  // Outside the window: night sky, a crescent moon, stars and far towers.
  const bite = op.move(op.rotateX(sd.cylinder(0, 0, 0, 0.25, 1, 0.02), PI / 2), -0.15, 0.09, 0)
  const moon = model(op.carve(0.03, sd.sphere(0, 0, 0, 0.3), bite), [0.35, -0.35, 0.35, 0.35], 0xffe9a8, 70)
  place(shine(moon, 0xffd98a, 0.75), 1.02, 2.98, wallZ - 0.25)
  place(flat(2.4, 2.4, 0x2b1d6b), 0.55, 2.95, wallZ - 0.7)
  const starY = [3.3, 3.45, 2.75, 2.7]
  const stars = [0.15, 0.5, 0.1, 0.62].map((x, i) => place(light(0.035, 0xffeeb0), x, starY[i], wallZ - 0.4))
  const tower = model(sd.cone(0, 0, 0, 0.17, 0.02, 0.9), [0.25, -0.05, 1, 0.25], 0x3f2d8c, 40)
  for (const x of [0, 0.35, 0.8]) place(tower.clone(), x, 1.65 + 0.3 * (x % 0.8), wallZ - 0.4)
  place(model(sd.capsule([0, 0, 0], [0, 1.95, 0], 0.035), [0.07, -0.05, 2, 0.07], 0x33245f, 60), 0.55, 1.7, wallZ)
  place(model(sd.box(0, 0, 0, 0.92, 0.08, 0.2, 0.05), [1, -0.12, 0.12, 0.25], 0x8a74d0, 36), 0.55, 1.72, wallZ + 0.12)

  // Shelves of books.
  const boards = [0, 0.85, 1.7, 2.55].map((y) => sd.box(0, y, 0, 1, 0.055, 0.22, 0.03))
  const sides = pair.map((s) => sd.box(s, 1.28, 0, 0.07, 1.36, 0.24, 0.03))
  const shelf = model(op.union(...boards, ...sides), [1.12, -0.1, 2.7, 0.28], 0x8a4f2c, 34)
  place(shelf, -1.7, 0.08, wallZ + 0.36)
  const books = [0xc8453f, 0x3f8fb8, 0xd99a3a, 0x7b56c4, 0x5d9a55].map((color) =>
    model(sd.box(0, 0.27, 0, 0.075, 0.27, 0.15, 0.03), [0.1, -0.03, 0.57, 0.18], color, 50),
  )
  for (let i = 0; i < 27; i++) {
    const book = place(books[(i * 7) % 5].clone(), -0.84 + (i % 9) * 0.205, 0.05 + 0.85 * floor(i / 9), 0.04, shelf)
    book.scale.y = 0.85 + 0.35 * abs(sin(i * 4.1))
    book.rotation.z = 0.05 * sin(i * 3.7)
  }

  // Keys. Each master hangs over the desk; the droid only ever carries a small copy, which starts and ends as a plain
  // lump: only the master keeps its shape.
  const triangle: Shape = (x, y, z) => max(abs(x) * 0.88 + y * 0.47 - 0.12, -y - 0.14, abs(z) - 0.06)
  const heads = [
    op.rotateZ(sd.box(0, 0, 0, 0.15, 0.15, 0.06, 0.03), PI / 4),
    op.rotateX(sd.cylinder(0, 0, 0, 0.19, 0.06, 0.03), PI / 2),
    triangle,
  ]
  const keys = heads.map((head, i) => {
    const teeth = [0.4, 0.53].map((y) => sd.capsule([0, -y, 0], [0.15, -y, 0], 0.035))
    const shaft = sd.capsule([0, -0.12, 0], [0, -0.55, 0], 0.045)
    const shape = op.union(op.carve(0.02, head, sd.sphere(0, 0, 0.02, 0.06)), shaft, ...teeth)
    return shine(model(shape, [0.28, -0.64, 0.28, 0.12], doors[i].color, 72, { lumps: 0.6 }), doors[i].color, 0.35)
  })
  const brass = 0xe0a03c
  const rackZ = -0.75
  place(model(sd.capsule([-1, 0, 0], [1, 0.04, 0], 0.055), [1.2, -0.1, 0.15, 0.1], brass, 50), -2.7, 3.62, rackZ)
  const cord = model(sd.capsule([0, 0, 0], [0, -0.3, 0], 0.022), [0.05, -0.33, 0.04, 0.05], brass, 90)
  const masters = keys.map((key, i) => {
    const master = place(group(cord.clone()), -3.4 + i * 0.7, 3.62, rackZ)
    place(key.clone(), 0, -0.5, 0, master)
    return master
  })
  const copies = keys.map((key) => {
    key.material = kit.clay(0xffffff, { vertexColors: true })
    return place(key, 0, 0, 0)
  })
  const bit = model(sd.sphere(0, 0, 0, 0.05), [0.08, -0.08, 0.08, 0.08], 0xffffff, 70)
  const bits = [0, 1, 2, 3, 4, 5, 6, 7].map(() => place(bit.clone(), 0, 0, 0))

  // Doors: the leaf swings into a lit passage behind the wall.
  const planks: Shape = (x, y, z) =>
    max(arch(0, 0, 0.34, 1.3)(x, y, z), abs(z) - 0.06 + 0.03 * max(0, 1 - abs(((x + 1.085) % 0.17) - 0.085) / 0.03))
  const leaf = model(planks, [0.4, 0, 1.7, 0.1], 0x9a5a30, 56)
  const rim: Shape = (x, y, z) => max(abs(arch(0, -0.2, 0.42, 1.5)(x, y, z)) - 0.07, abs(z) - 0.1)
  const trim = model(rim, [0.55, 0, 1.85, 0.15], 0x8a74d0, 44)
  const drop = kit.sculpt(sd.drop(0, 0, 0, 0.065, 0.015, 0.25), [-0.1, -0.06, -0.1, 0.1, 0.28, 0.1], { detail: 90 })
  const flame = new THREE.Mesh(drop, plainColor(0xffb937))
  const sconce = model(sd.cone(0, -0.3, 0, 0.035, 0.075, 0.3), [0.1, -0.33, 0.03, 0.1], brass, 80)
  const gates = doors.map(({ x, color }, i) => {
    const hinge = place(group(), x + 0.34, 0, wallZ)
    place(leaf.clone(), -0.34, 0, 0, hinge)
    const badge = shine(model(op.scale(heads[i], 0.72, 0.72, 0.72), [0.2, -0.2, 0.2, 0.08], color, 80), color)
    place(badge, -0.34, 1.12, 0.08, hinge)
    place(trim.clone(), x, 0, wallZ + 0.14)
    const passage = place(flat(2.4, 1.9, 0xffb44a), x + 0.4, 0.9, wallZ - 1.5)
    const torches = pair.map((side) => {
      place(sconce.clone(), x + side / 2, 1.95, wallZ + 0.3)
      return place(flame.clone(), x + side / 2, 1.95, wallZ + 0.3)
    })
    return { hinge, badge, passage, torches }
  })
  const doorLight = place(new THREE.PointLight(0xffa040, 0, 4, 1.4), 0, 1.9, wallZ + 0.95)

  // The desk, with a candle and an open ledger.
  const table = op.union(sd.box(0, 0.78, 0, 0.62, 0.07, 0.36, 0.04), sd.box(0, 0.38, 0, 0.5, 0.4, 0.27, 0.05))
  const desk = place(model(table, [0.7, 0, 0.9, 0.42], 0xa8632f, 44), -2.2, 0, 0.35)
  const pages = pair.map((s) => op.rotateZ(sd.box(s * 0.16, 0, 0, 0.16, 0.03, 0.15, 0.02), s * -0.12))
  const ledger = place(model(op.union(...pages), [0.38, -0.08, 0.1, 0.2], 0xf4e6c4, 80), 0.08, 0.89, 0.08, desk)
  ledger.rotation.x = 0.25
  const candle = model(sd.cylinder(0, 0.12, 0, 0.055, 0.13, 0.03), [0.1, -0.03, 0.28, 0.1], 0xf4e6c4, 80)
  place(candle, -0.45, 0.85, 0.1, desk)
  const candleFlame = place(flame.clone(), -2.65, 1.17, 0.45)
  const ember = place(flame.clone(), 0, 0, 0)
  const candleLight = place(new THREE.PointLight(0xffa040, 5, 5, 1.6), -2.4, 1.6, 0.95)

  // The Speaker: a robe, a hood that turns and nods on its own, eyes and brows in the dark, and one arm.
  const cloth = op.folds(sd.cone(0, 0, 0, 0.56, 0.24, 1.55, 0.1), [1, 0, 0], 0.2, 0.03)
  const robe = model(op.blend(0.14, cloth, sd.sphere(0, 1.42, 0, 0.27)), [0.7, 0, 1.8, 0.65], 0x9a4fd0, 46)
  const cowl = op.blend(0.12, sd.ellipsoid(0, 0.27, 0, 0.34, 0.38, 0.34), sd.sphere(0, 0.59, -0.12, 0.1))
  const opening = sd.ellipsoid(0, 0.23, 0.3, 0.2, 0.25, 0.24)
  const hood = model(op.carve(0.05, cowl, opening), [0.45, -0.2, 0.75, 0.45], 0x9a4fd0, 46)
  const face = model(sd.ellipsoid(0, 0.23, 0.06, 0.2, 0.24, 0.16), [0.25, -0.05, 0.51, 0.26], 0x1b1030, 50)
  const speaker = place(group(robe), -2.3, 0, -0.45)
  speaker.rotation.y = 0.35
  const head = place(group(hood, face), 0, 1.45, 0, speaker)
  const brow = model(sd.capsule([-0.07, 0, 0], [0.07, 0, 0], 0.028), [0.12, -0.05, 0.05, 0.05], 0xc98bf0, 90)
  const gaze = pair.map((side) => ({
    side,
    eye: place(light(0.06, 0xffb937), side * 0.095, 0.23, 0.2, head),
    lid: place(brow.clone(), side * 0.1, 0.34, 0.24, head),
  }))
  // Arms are modeled standing up, then laid over: the shoulder is at 0 and the hand at 0.66.
  const sleeve = model(sd.capsule([0, 0, 0], [0, 0.5, 0], 0.11, 0.15), [0.2, -0.16, 0.7, 0.2], 0xb066e4, 56)
  const hand = model(sd.ellipsoid(0, 0.68, 0, 0.075, 0.1, 0.075), [0.1, 0.54, 0.82, 0.1], 0xe8b08a, 80)
  sleeve.rotation.z = hand.rotation.z = -PI / 2
  const arm = place(group(sleeve, hand), 0.26, 1.32, 0.12, speaker)

  // The droid: a printer on tracks, with a head that swivels all the way round and square hubs that show it rolling.
  const white = 0xe4def4
  const violet = 0x8a74d0
  const shell = model(sd.box(0, 0.52, 0, 0.27, 0.3, 0.22, 0.08), [0.32, 0.18, 0.86, 0.27], white, 64)
  const treads = pair.map((s) => sd.box(s * 0.25, 0.14, 0, 0.09, 0.14, 0.3, 0.1))
  const tracks = model(op.union(...treads), [0.38, 0, 0.32, 0.34], 0x3b2f63, 60)
  const slot = model(sd.box(0, 0.56, 0.215, 0.17, 0.03, 0.03, 0.02), [0.2, 0.5, 0.62, 0.28], 0x3b2f63, 90)
  const droid = place(group(shell, tracks, slot), 0, 0, 0)
  const hub = model(sd.box(0, 0, 0, 0.025, 0.07, 0.07, 0.02), [0.05, -0.1, 0.1, 0.1], violet, 90)
  const hubs = [0, 1, 2, 3, 4, 5].map((i) =>
    place(hub.clone(), pair[i % 2] * 0.33, 0.14, 0.19 * (floor(i / 2) - 1), droid),
  )
  const skull = model(sd.box(0, 0.12, 0, 0.21, 0.14, 0.18, 0.07), [0.26, -0.05, 0.3, 0.23], white, 64)
  const visor = model(sd.box(0, 0.13, 0.17, 0.155, 0.085, 0.04, 0.03), [0.2, 0.01, 0.25, 0.24], 0x241a45, 90)
  const top = place(group(skull, visor), 0, 0.74, 0, droid)
  const leds = pair.map((side) => place(light(0.036, 0x7ff3ff), side * 0.07, 0.13, 0.215, top))
  const rod = model(sd.capsule([0, 0, 0], [0.03, 0.28, 0], 0.02), [0.09, -0.04, 0.32, 0.05], violet, 90)
  const antenna = place(group(rod), 0, 0.22, 0, top)
  const lamp = place(light(0.045, 0xff5a4a), 0.03, 0.3, 0, antenna)
  const grip = op.blend(0.03, sd.capsule([0, 0, 0], [0, 0, 0.26], 0.04), sd.sphere(0, 0, 0.3, 0.07))
  const claw = place(group(model(grip, [0.1, -0.1, 0.1, 0.4], violet, 80)), 0.32, 0.56, 0, droid)
  droid.rotation.order = top.rotation.order = 'YXZ'

  const lines = (x: number, y: number) =>
    abs(x) < 0.09 && abs(((y + 0.02) % 0.09) - 0.045) < 0.014 ? 0x6b55a8 : 0xfff3d2
  const sheet = sd.box(0, 0.2, 0, 0.14, 0.2, 0.018, 0.015)
  const paper = place(model(sheet, [0.18, -0.03, 0.43, 0.05], 0xfff3d2, 110, { lumps: 0.3, paint: lines }), 0, 0, 0)

  const paint = new THREE.Color()
  const [at, from, to] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()]
  const made = new THREE.Vector3(-1.5, 2.3, -0.45)
  // Where the request lands, by visit: over the face, on the brow like a hat, or under the eyes like a beard.
  const spotY = [0.02, 0.42, -0.38]
  const spotZ = [0.42, 0.3, 0.5]
  return {
    resize: fit,
    update(time: number, frame: number) {
      const { visit, lit, open, keeper, droid: d, paper: p, key: k } = beats(time, frame)
      const twos = floor(frame / 2),
        gateX = doors[visit].x,
        master = masters[visit]

      // Fire, stars and doors. Nothing flickers faster than on twos.
      const flicker = (fire: typeof flame, i: number) => kit.squash(fire, 1 + 0.1 * sin(twos * 2.4 + i * 1.9))
      stars.forEach((s, i) => s.scale.setScalar((frame + i * 17) % 40 < 5 ? 1.7 : 1))
      flicker(candleFlame, 0)
      candleLight.intensity = 5 + 0.2 * sin(twos * 2.4)
      gates.forEach(({ hinge, badge, passage, torches }, i) => {
        const on = i === visit ? lit : 0
        torches.forEach((fire, side) => {
          fire.visible = on > 0.2
          flicker(fire, i + side)
        })
        ;(badge.material as MeshStandardMaterial).emissiveIntensity = 0.15 + 0.7 * on
        hinge.rotation.y = i === visit ? -1.75 * open : 0
        passage.visible = i === visit && open > 0
      })
      doorLight.position.x = gateX
      doorLight.intensity = 6 * lit

      kit.squash(speaker, keeper.squash)
      speaker.rotation.x = keeper.back
      speaker.rotation.z = keeper.tilt
      head.rotation.set(keeper.nod, keeper.turn, keeper.cock)
      arm.rotation.set(0, keeper.swing, keeper.raise)
      gaze.forEach(({ eye, lid, side }) => {
        eye.scale.set(1, keeper.wake, 0.6)
        lid.position.y = 0.335 - 0.07 * min(0, keeper.frown) - 0.05 * (1 - keeper.wake)
        lid.rotation.z = -side * keeper.frown
      })

      const x = mix(mix(4.3, -0.75, d.arrive), gateX, d.travel),
        z = mix(mix(0.9, -0.55, d.travel), wallZ - 1.25, d.enter)
      droid.visible = d.shown
      droid.position.set(x, 0, z)
      droid.rotation.set(d.lean, mix(mix(d.yaw, Math.atan2(gateX + 0.75, -1.45), d.spin), PI, d.turn), 0.02 * d.rock)
      kit.squash(droid, d.squash)
      hubs.forEach((h) => (h.rotation.x = (x - z + 0.5 * droid.rotation.y) / 0.14))
      antenna.rotation.x = -2.5 * d.lean
      top.rotation.set(d.chin, d.look, 0)
      leds.forEach((eye) => (eye.scale.y = d.blink ? 0.1 : 1))
      lamp.material.color.set(d.bulb ? 0xff5a4a : 0x7a2438)
      claw.rotation.x = 0.3 - 0.9 * d.claw
      masters.forEach((m, i) => (m.rotation.z = 0.02 * sin((time * PI) / 1.5 + i) + (i === visit ? k.knock : 0)))
      for (const posed of [droid, speaker, master]) posed.updateMatrixWorld()

      droid.localToWorld(from.set(0, 0.5, 0.27))
      head.localToWorld(to.set(0, spotY[visit], spotZ[visit]))
      arm.localToWorld(at.set(0.7, -0.36, 0.06))
      paper.visible = p.printed > 0 && p.tuck < 1
      paper.position.lerpVectors(from, to, p.fly).lerp(at, p.peel)
      paper.position.y += 0.45 * sin(PI * p.fly)
      paper.scale.setScalar(1 - 0.85 * p.tuck)
      paper.scale.y *= max(0.01, p.printed)
      paper.rotation.set(-0.15 - 2 * PI * (p.fly % 1) - 0.3 * (p.fly - p.peel), mix(droid.rotation.y, 0.35, p.fly), 0)

      master.children[1].scale.set(1 / Math.sqrt(k.stretch), k.stretch, 1)
      claw.localToWorld(at.set(0, 0.22, 0.32))
      copies.forEach((copy, i) => (copy.visible = i === visit && k.shown))
      const copy = copies[visit]
      master.localToWorld(to.set(0.9 * k.side, -0.5 - 0.9 * k.low, 0.2))
      copy.position.lerpVectors(to, made, k.drop * k.drop).lerp(at, k.toss)
      copy.position.lerp(to.set(gateX + 0.14, 0.95, wallZ + 0.2), k.lock)
      copy.position.y += 0.5 * sin(PI * k.toss)
      copy.scale.set(max(0.01, k.wide), max(0.01, k.tall), 1)
      copy.scale.multiplyScalar(mix(k.start, 0.62, k.drop) * (1 - 0.35 * k.lock))
      copy.rotation.set(-1.2 * k.lock, 0, 2 * PI * k.toss + 1.5 * k.twist)
      const skin = copy.material as MeshStandardMaterial
      skin.color.set(doors[visit].color).lerp(paint.set(k.tint), k.shade)
      skin.emissive.copy(skin.color)
      skin.transparent = k.opacity < 1
      skin.opacity = k.opacity
      ember.visible = k.ember
      ember.position.copy(copy.position)
      ember.position.y -= 0.6 * copy.scale.y * (1 - k.lock)
      flicker(ember, 0)
      ;(bit.material as MeshStandardMaterial).color.set(k.tint)
      bits.forEach((b, i) => {
        const { x, fall, size } = k.bits[i]
        b.visible = size > 0
        b.scale.setScalar(max(0.01, size))
        b.position.copy(copy.position)
        b.position.x += 0.9 * x
        b.position.y = mix(copy.position.y, 0.05, fall)
        b.position.z += 0.4 * max(0, fall)
      })
    },
  }
}
