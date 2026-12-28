// The clay castle: the set, the characters and the tricks they share. Each telling (clay-castle.ts, clay-comedy.ts) is
// only a script of who does what and when, played on this stage.
// A floor of -99 tells the kit a piece stands on nothing, so it bakes no ground shade into it.
// Sent to the browser on the clay pages only, so `stage` may use nothing from outside itself but its argument.
import type { SceneContext, SceneMeta } from 'claymation/stage'
import type { Mesh, MeshStandardMaterial } from 'three'
import type { Bounds, ClayOptions, Shape } from 'claymation/kit'

// At exactly 12 poses a second each pose is due on a screen refresh, and Chrome's rounded frame times then hold some
// poses for 4 refreshes and others for 6. A rate just under 12 keeps nearly every pose up for 5.
export const look: SceneMeta = {
  fps: 11.98,
  light: [0xbfb0ff, 1.5, [-2.4, 4.4, 4.2], 0x8f7be0, 0x6a3f6e, 1.5, 0x9fb8ff, 1.2, 1.15],
  set: { backdrop: 0x1a1236, size: 9, pool: 0 },
  lens: { focus: 0.45, band: 0.3, blur: 1.6, vignette: 0.25 },
}

export type Stage = ReturnType<typeof stage>

export function stage({ THREE, kit, scene, camera, set, aspect }: SceneContext) {
  const { sd, op, piece } = kit
  const { sin, PI, min, max, hypot, abs, round, floor } = Math
  const fit = (a: number) =>
    kit.frame(camera, a, { target: [0, 1.72, 0], dir: [0, 0.3, 1], width: 7.7, height: 4.8, fov: 28 })
  fit(aspect)
  set.backdrop.visible = false
  scene.background = new THREE.Color(0x120b28)

  let seed = 1
  const clay = (f: Shape, b: Bounds, color: number, detail = 48, material: ClayOptions = {}, lumps = 1) =>
    piece(f, b, color, { seed: ++seed, detail, material, lumps, floor: -99 })
  const group = (...children: InstanceType<typeof THREE.Object3D>[]) => new THREE.Group().add(...children)
  const flat = (w: number, h: number, color: number, x: number, y: number, z: number) => {
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color }))
    mesh.position.set(x, y, z)
    return mesh
  }
  const shine = (mesh: Mesh, color: number, strength = 1) => {
    const material = mesh.material as MeshStandardMaterial
    material.emissive.set(color)
    material.emissiveIntensity = strength
  }
  const mix = (a: number, b: number, p: number) => a + (b - a) * p

  // The room: a stone wall with a window and three doorways, and a tiled floor.
  const wallZ = -1.6
  const doors = [
    { x: 1.75, color: 0x2fd3ea },
    { x: 2.75, color: 0xf0455c },
    { x: 3.75, color: 0x5fd84f },
  ]
  const arch = (x: number, y: number, half: number, rise: number, inset = 0): Shape =>
    op.union(
      sd.box(x, y + rise / 2, 0, half - inset, rise / 2, 1, 0.02),
      op.scale(op.move(op.rotateX(sd.cylinder(0, 0, 0, half - inset, 1, 0.02), PI / 2), x, y + rise, 0), 1, 1, 1),
    )
  const holes = op.union(arch(0.55, 1.75, 0.72, 1.15), ...doors.map((d) => arch(d.x, -0.2, 0.36, 1.5)))
  const seams = (u: number, v: number, w: number, h: number) => {
    const row = floor(v / h),
      across = u / w + (row % 2) / 2
    return min(abs(v / h - round(v / h)) * h, abs(across - round(across)) * w)
  }
  const wallShape: Shape = (x, y, z) =>
    max(
      sd.box(0, 2.3, 0, 5.4, 2.6, 0.16, 0.05)(x, y, z) + 0.05 * max(0, 1 - seams(x, y, 0.95, 0.46) / 0.07),
      -holes(x, y, z),
    )
  const wall = piece(wallShape, [-5.3, -0.1, -0.25, 5.3, 4.7, 0.25], 0x6a54b4, {
    detail: 26,
    lumps: 0.8,
    paint: (x, y) =>
      new THREE.Color(0x6a54b4).lerp(new THREE.Color(0x3a2a78), max(0, 1 - seams(x, y, 0.95, 0.46) / 0.08)),
  })
  wall.position.z = wallZ
  const ground = piece(
    (x, y, z) => sd.box(0, -0.15, 0, 5.4, 0.15, 3.4, 0.04)(x, y, z) + 0.04 * max(0, 1 - seams(x, z, 1.15, 0.8) / 0.06),
    [-5.3, -0.2, -3.4, 5.3, 0.08, 3.3],
    0x57439c,
    {
      detail: 24,
      floor: -99,
      paint: (x, _y, z) =>
        new THREE.Color(0x57439c).lerp(new THREE.Color(0x2c1f60), max(0, 1 - seams(x, z, 1.15, 0.8) / 0.07)),
    },
  )
  scene.add(wall, ground)

  // Outside the window: night sky, a crescent moon, stars and far towers.
  const moon = clay(
    op.carve(
      0.03,
      sd.sphere(0, 0, 0, 0.3),
      op.move(op.rotateX(sd.cylinder(0, 0, 0, 0.25, 1, 0.02), PI / 2), -0.15, 0.09, 0),
    ),
    [-0.35, -0.35, -0.35, 0.35, 0.35, 0.35],
    0xffe9a8,
    70,
  )
  shine(moon, 0xffd98a, 0.75)
  moon.position.set(1.02, 2.98, wallZ - 0.25)
  scene.add(moon, flat(2.4, 2.4, 0x2b1d6b, 0.55, 2.95, wallZ - 0.7))
  const star = clay(sd.sphere(0, 0, 0, 0.035), [-0.06, -0.06, -0.06, 0.06, 0.06, 0.06], 0xfff7c6, 80)
  shine(star, 0xfff0b0)
  const stars = (
    [
      [0.15, 3.3],
      [0.5, 3.45],
      [0.1, 2.75],
      [0.62, 2.7],
    ] as const
  ).map(([x, y]) => {
    const copy = star.clone()
    copy.position.set(x, y, wallZ - 0.4)
    scene.add(copy)
    return copy
  })
  const towers = clay(
    op.union(
      ...[-0.5, -0.15, 0.3].map((x, i) =>
        op.union(
          sd.cylinder(x, 0, 0, 0.13, 0.4 + 0.12 * (i % 2), 0.03),
          sd.cone(x, 0.38 + 0.12 * (i % 2), 0, 0.19, 0, 0.36),
        ),
      ),
      sd.box(0, -0.2, 0, 0.8, 0.25, 0.1, 0.05),
    ),
    [-0.85, -0.45, -0.25, 0.85, 0.95, 0.25],
    0x3f2d8c,
    40,
  )
  towers.position.set(0.5, 1.95, wallZ - 0.4)
  const bar = clay(sd.capsule([0, 1.7, 0], [0, 3.65, 0], 0.035), [-0.07, 1.65, -0.07, 0.07, 3.7, 0.07], 0x33245f, 60)
  bar.position.set(0.55, 0, wallZ)
  const sill = clay(sd.box(0, 0, 0, 0.92, 0.08, 0.2, 0.05), [-1, -0.12, -0.25, 1, 0.12, 0.25], 0x8a74d0, 36)
  sill.position.set(0.55, 1.72, wallZ + 0.12)
  scene.add(towers, bar, sill)

  // Shelves of books, and the banner.
  const shelf = clay(
    op.union(
      ...[0, 0.85, 1.7, 2.55].map((y) => sd.box(0, y, 0, 1.0, 0.055, 0.22, 0.03)),
      sd.box(-1, 1.28, 0, 0.07, 1.36, 0.24, 0.03),
      sd.box(1, 1.28, 0, 0.07, 1.36, 0.24, 0.03),
    ),
    [-1.12, -0.1, -0.28, 1.12, 2.7, 0.28],
    0x8a4f2c,
    34,
  )
  shelf.position.set(-1.7, 0.08, wallZ + 0.36)
  const book = clay(sd.box(0, 0.27, 0, 0.075, 0.27, 0.15, 0.03), [-0.1, -0.03, -0.18, 0.1, 0.57, 0.18], 0xffffff, 50)
  scene.add(shelf)
  const bookColors = [0xc8453f, 0x3f8fb8, 0xd99a3a, 0x7b56c4, 0x5d9a55]
  for (let i = 0; i < 27; i++) {
    const copy = new THREE.Mesh(book.geometry, kit.clay(bookColors[(i * 7) % 5], { vertexColors: true }))
    copy.position.set(-0.84 + (i % 9) * 0.205, 0.05 + 0.85 * floor(i / 9), 0.04)
    copy.scale.y = 0.85 + 0.35 * abs(sin(i * 4.1))
    copy.rotation.z = 0.05 * sin(i * 3.7)
    copy.castShadow = copy.receiveShadow = true
    shelf.add(copy)
  }

  // Keys. Each master key hangs over the desk; the droid only ever carries a small copy.
  const diamond = op.rotateZ(sd.box(0, 0, 0, 0.15, 0.15, 0.06, 0.03), PI / 4)
  const circle = op.rotateX(sd.cylinder(0, 0, 0, 0.19, 0.06, 0.03), PI / 2)
  const triangle: Shape = (x, y, z) =>
    max(hypot(max(abs(x) * 0.88 + y * 0.47 - 0.1, 0), 0) - 0.02, -y - 0.14, abs(z) - 0.06)
  const heads = [diamond, circle, triangle]
  const keys = heads.map((head, i) => {
    const shape = op.union(
      op.carve(0.02, head, sd.sphere(0, 0, 0.02, 0.06)),
      sd.capsule([0, -0.12, 0], [0, -0.55, 0], 0.045),
      sd.capsule([0, -0.4, 0], [0.14, -0.4, 0], 0.035),
      sd.capsule([0, -0.53, 0], [0.16, -0.53, 0], 0.035),
    )
    const key = clay(shape, [-0.28, -0.64, -0.12, 0.28, 0.28, 0.12], doors[i].color, 72, { shine: 0.6 }, 0.6)
    shine(key, doors[i].color, 0.35)
    return key
  })
  const rackZ = -0.75
  const rack = clay(
    sd.capsule([-3.75, 3.62, 0], [-1.65, 3.66, 0], 0.055),
    [-3.9, 3.5, -0.1, -1.5, 3.8, 0.1],
    0xe0a03c,
    50,
  )
  rack.position.z = rackZ
  scene.add(rack)
  const masters = keys.map((key, i) => {
    const cord = clay(sd.capsule([0, 0, 0], [0, -0.3, 0], 0.022), [-0.05, -0.33, -0.05, 0.05, 0.04, 0.05], 0xe0a03c, 90)
    const hung = key.clone()
    hung.position.y = -0.5
    const master = group(cord, hung)
    master.position.set(-3.4 + i * 0.7, 3.62, rackZ)
    scene.add(master)
    return master
  })
  const copies = keys.map((key) => {
    const copy = key.clone()
    copy.scale.setScalar(0.62)
    scene.add(copy)
    return copy
  })
  // The copy starts and ends as this plain lump: only the master keeps its shape.
  const lump = clay(
    op.blend(
      0.06,
      sd.sphere(0, 0, 0, 0.12),
      sd.sphere(-0.05, 0.05, 0.03, 0.1),
      sd.sphere(0.06, 0.03, 0.02, 0.09),
      sd.sphere(0.02, -0.07, 0, 0.09),
    ),
    [-0.22, -0.22, -0.2, 0.22, 0.22, 0.2],
    0xffffff,
    60,
  )
  const lumpColor = (lump.material as MeshStandardMaterial).color
  const plain = new THREE.Color(0xd9d2c0),
    copyColors = doors.map((d) => new THREE.Color(d.color))
  scene.add(lump)

  // Doors: the leaf swings into a lit passage behind the wall.
  const leafShape = arch(0, 0, 0.34, 1.3)
  const leafGrooves: Shape = (x, y, z) =>
    max(leafShape(x, y, z), abs(z) - 0.06 + 0.03 * max(0, 1 - abs(((x + 1.085) % 0.17) - 0.085) / 0.03))
  const leaf = clay(leafGrooves, [-0.4, 0, -0.1, 0.4, 1.7, 0.1], 0x9a5a30, 56)
  const trim = clay(
    (x, y, z) => max(abs(arch(0, -0.2, 0.42, 1.5)(x, y, z)) - 0.07, abs(z) - 0.1),
    [-0.55, 0, -0.15, 0.55, 1.85, 0.15],
    0x8a74d0,
    44,
  )
  const flame = new THREE.Mesh(
    kit.sculpt(sd.drop(0, 0, 0, 0.065, 0.015, 0.25), [-0.1, -0.06, -0.1, 0.1, 0.28, 0.1], { detail: 90, ao: 0 }),
    new THREE.MeshBasicMaterial({ color: 0xffb937, toneMapped: false }),
  )
  const torchBase = clay(sd.cone(0, -0.3, 0, 0.035, 0.075, 0.3), [-0.1, -0.33, -0.1, 0.1, 0.03, 0.1], 0xe0a03c, 80)
  const torch = (x: number, y: number, z: number) => {
    const fire = flame.clone(),
      made = group(torchBase.clone(), fire)
    made.position.set(x, y, z)
    scene.add(made)
    return fire
  }
  const gates = doors.map(({ x, color }, i) => {
    const hinge = group(leaf.clone())
    hinge.children[0].position.x = -0.34
    hinge.position.set(x + 0.34, 0, wallZ)
    const badge = clay(
      op.scale(heads[i], 0.72, 0.72, 0.72),
      [-0.2, -0.2, -0.08, 0.2, 0.2, 0.08],
      color,
      80,
      { shine: 0.7 },
      0.5,
    )
    shine(badge, color)
    badge.position.set(-0.34, 1.12, 0.08)
    hinge.add(badge)
    const frame = trim.clone()
    frame.position.set(x, 0, wallZ + 0.14)
    const passage = flat(2.4, 1.9, 0xffb44a, x + 0.4, 0.9, wallZ - 1.5)
    const torches = [x - 0.5, x + 0.5].map((tx) => torch(tx, 1.95, wallZ + 0.3))
    scene.add(hinge, frame, passage)
    return { hinge, badge, passage, torches }
  })
  const doorLight = new THREE.PointLight(0xffa040, 0, 4, 1.4)
  scene.add(doorLight)

  // The desk, with a candle and an open ledger.
  const desk = clay(
    op.union(sd.box(0, 0.78, 0, 0.62, 0.07, 0.36, 0.04), sd.box(0, 0.38, 0, 0.5, 0.4, 0.27, 0.05)),
    [-0.7, 0, -0.42, 0.7, 0.9, 0.42],
    0xa8632f,
    44,
  )
  const ledger = clay(
    op.union(
      op.rotateZ(sd.box(-0.16, 0, 0, 0.16, 0.03, 0.15, 0.02), 0.12),
      op.rotateZ(sd.box(0.16, 0, 0, 0.16, 0.03, 0.15, 0.02), -0.12),
    ),
    [-0.38, -0.08, -0.2, 0.38, 0.1, 0.2],
    0xf4e6c4,
    80,
  )
  ledger.position.set(0.08, 0.89, 0.08)
  ledger.rotation.x = 0.25
  const candle = clay(sd.cylinder(0, 0.12, 0, 0.055, 0.13, 0.03), [-0.1, -0.03, -0.1, 0.1, 0.28, 0.1], 0xf4e6c4, 80)
  candle.position.set(-0.45, 0.85, 0.1)
  const station = group(desk, ledger, candle)
  station.position.set(-2.2, 0, 0.35)
  scene.add(station)
  const candleFlame = torch(-2.65, 1.17, 0.45)
  candleFlame.parent!.children[0].visible = false
  const candleLight = new THREE.PointLight(0xffa040, 5, 5, 1.6)
  candleLight.position.set(-2.4, 1.6, 0.95)
  scene.add(candleLight)

  // The Speaker: a robe, a hood that turns and nods on its own, eyes and brows in the dark, and one arm.
  const robe = clay(
    op.blend(
      0.14,
      op.folds(sd.cone(0, 0, 0, 0.56, 0.24, 1.55, 0.1), [1, 0, 0], 0.2, 0.03),
      sd.sphere(0, 1.42, 0, 0.27),
    ),
    [-0.7, 0, -0.65, 0.7, 1.8, 0.65],
    0x9a4fd0,
    46,
  )
  const hood = clay(
    op.carve(
      0.05,
      op.blend(0.12, sd.ellipsoid(0, 0.27, 0, 0.34, 0.38, 0.34), sd.sphere(0, 0.59, -0.12, 0.1)),
      sd.ellipsoid(0, 0.23, 0.3, 0.2, 0.25, 0.24),
    ),
    [-0.45, -0.2, -0.45, 0.45, 0.75, 0.45],
    0x9a4fd0,
    46,
  )
  const face = clay(sd.ellipsoid(0, 0.23, 0.06, 0.2, 0.24, 0.16), [-0.25, -0.05, -0.15, 0.25, 0.51, 0.26], 0x1b1030, 50)
  const light = (radius: number, color: number) =>
    new THREE.Mesh(new THREE.SphereGeometry(radius, 16, 12), new THREE.MeshBasicMaterial({ color, toneMapped: false }))
  const brow = clay(
    sd.capsule([-0.05, 0, 0], [0.05, 0, 0], 0.02),
    [-0.09, -0.04, -0.04, 0.09, 0.04, 0.04],
    0xc98bf0,
    90,
  )
  const gaze = [-1, 1].map((side) => {
    const eye = light(0.06, 0xffb937),
      lid = brow.clone()
    eye.position.set(side * 0.095, 0.23, 0.2)
    lid.position.set(side * 0.1, 0.34, 0.24)
    lid.scale.setScalar(1.4)
    return { eye, lid, side }
  })
  const head = group(hood, face, ...gaze.flatMap(({ eye, lid }) => [eye, lid]))
  head.position.y = 1.45
  const armShape = op.blend(0.05, sd.capsule([0, 0, 0], [0.5, 0, 0], 0.1, 0.15), sd.sphere(0, 0, 0, 0.12))
  const sleeve = clay(
    op.carve(0.03, armShape, sd.sphere(0.66, 0, 0, 0.13)),
    [-0.16, -0.2, -0.2, 0.7, 0.2, 0.2],
    0xb066e4,
    56,
  )
  const hand = clay(sd.ellipsoid(0.66, 0, 0, 0.1, 0.075, 0.075), [0.52, -0.1, -0.1, 0.8, 0.1, 0.1], 0xe8b08a, 80)
  const arm = group(sleeve, hand)
  arm.position.set(0.26, 1.32, 0.12)
  const speaker = group(robe, head, arm)
  speaker.position.set(-2.3, 0, -0.45)
  speaker.rotation.y = 0.35
  scene.add(speaker)

  // The droid: a printer on tracks, with a head that swivels all the way round and square hubs that show it rolling.
  const shell = clay(sd.box(0, 0.52, 0, 0.27, 0.3, 0.22, 0.08), [-0.32, 0.18, -0.27, 0.32, 0.86, 0.27], 0xe4def4, 64)
  const tracks = clay(
    op.union(...[-1, 1].map((s) => sd.box(s * 0.25, 0.14, 0, 0.09, 0.14, 0.3, 0.1))),
    [-0.38, 0, -0.34, 0.38, 0.32, 0.34],
    0x3b2f63,
    60,
  )
  const hub = clay(sd.box(0, 0, 0, 0.025, 0.07, 0.07, 0.02), [-0.05, -0.1, -0.1, 0.05, 0.1, 0.1], 0x8a74d0, 90)
  const hubs = [-1, 1].flatMap((side) =>
    [-0.19, 0, 0.19].map((z) => {
      const copy = hub.clone()
      copy.position.set(side * 0.33, 0.14, z)
      return copy
    }),
  )
  const slot = clay(sd.box(0, 0.56, 0.215, 0.17, 0.03, 0.03, 0.02), [-0.2, 0.5, 0.16, 0.2, 0.62, 0.28], 0x3b2f63, 90)
  const skull = clay(sd.box(0, 0.12, 0, 0.21, 0.14, 0.18, 0.07), [-0.26, -0.05, -0.23, 0.26, 0.3, 0.23], 0xe4def4, 64)
  const visor = clay(sd.box(0, 0.13, 0.17, 0.155, 0.085, 0.04, 0.03), [-0.2, 0.01, 0.1, 0.2, 0.25, 0.24], 0x241a45, 90)
  const lamp = light(0.045, 0xff5a4a)
  lamp.position.set(0.03, 0.3, 0)
  const antenna = group(
    clay(sd.capsule([0, 0, 0], [0.03, 0.28, 0], 0.02), [-0.05, -0.04, -0.05, 0.09, 0.32, 0.05], 0x8a74d0, 90),
    lamp,
  )
  antenna.position.y = 0.22
  const leds = [-1, 1].map((side) => {
    const eye = light(0.036, 0x7ff3ff)
    eye.position.set(side * 0.07, 0.13, 0.215)
    return eye
  })
  const top = group(skull, visor, antenna, ...leds)
  top.position.y = 0.74
  top.rotation.order = 'YXZ'
  const claw = group(
    clay(
      op.blend(0.03, sd.capsule([0, 0, 0], [0, 0, 0.26], 0.04), sd.sphere(0, 0, 0.3, 0.07)),
      [-0.1, -0.1, -0.06, 0.1, 0.1, 0.4],
      0x8a74d0,
      80,
    ),
  )
  claw.position.set(0.32, 0.56, 0)
  const droid = group(shell, tracks, slot, top, claw, ...hubs)
  droid.rotation.order = 'YXZ'
  scene.add(droid)

  const paper = piece(sd.box(0, 0.2, 0, 0.14, 0.2, 0.018, 0.015), [-0.18, -0.03, -0.05, 0.18, 0.43, 0.05], 0xfff3d2, {
    detail: 110,
    lumps: 0.3,
    floor: -99,
    paint: (x, y) => (abs(x) < 0.09 && abs(((y + 0.02) % 0.09) - 0.045) < 0.014 ? 0x6b55a8 : 0xfff3d2),
  })
  scene.add(paper)

  type Pose = [at: number, to: number, length?: number]
  const [at, from, to] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()]
  const made = new THREE.Vector3(-1.5, 2.3, -0.45)

  // The ways anything moves. `phase` eases a move in and out. `cruise` gets up to a steady speed and keeps it, for
  // tracks. `pose` starts from a value and goes to each next one at its time, in a quarter second unless told, then holds.
  const timing = (t: number) => {
    const along = (start: number, length: number) => min(1, max(0, (t - start) / length))
    const phase = (start: number, length: number) => kit.ease.inOut(along(start, length))
    const cruise = (start: number, length: number) => {
      const p = along(start, length)
      return p < 0.25 ? (8 * p * p) / 3 : p > 0.75 ? 1 - (8 * (1 - p) * (1 - p)) / 3 : (4 * p - 0.5) / 3
    }
    const pose = (value: number, ...poses: Pose[]) =>
      poses.reduce((v, [start, next, length = 0.25]) => mix(v, next, phase(start, length)), value)
    const blink = (...times: number[]) => times.some((b) => t >= b && t < b + 0.17)
    return { along, phase, cruise, pose, blink }
  }

  // Fire, stars and the three doors: only the visited one is lit and opens. Nothing flickers faster than on twos.
  const room = (frame: number, visit: number, lit: number, open: number) => {
    const twos = floor(frame / 2)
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
    doorLight.position.set(doors[visit].x, 1.9, wallZ + 0.95)
    doorLight.intensity = 6 * lit
  }

  // The Speaker's eyes: how awake (0 to 1) and how cross (negative is startled).
  const eyes = (wake: number, frown: number) =>
    gaze.forEach(({ eye, lid, side }) => {
      eye.scale.set(1, wake, 0.6)
      lid.position.y = 0.335 - 0.07 * min(0, frown) - 0.05 * (1 - wake)
      lid.rotation.z = -side * frown
    })

  // The droid's trip to the desk, round to face its door, over there, and in. Each leg runs from 0 to 1.
  type Trip = { arrive: number; spin: number; travel: number; turn: number; enter: number; yaw: number; lean: number }
  const drive = (frame: number, visit: number, { arrive, spin, travel, turn, enter, yaw, lean }: Trip) => {
    const gateX = doors[visit].x,
      heading = Math.atan2(gateX + 0.75, -1.45)
    const x = mix(mix(4.3, -0.75, arrive), gateX, travel),
      z = mix(mix(0.9, -0.55, travel), wallZ - 1.25, enter)
    const rolling = [arrive, spin, travel, enter].some((p) => p > 0 && p < 1)
    droid.position.set(x, 0, z)
    droid.rotation.set(
      lean,
      mix(mix(yaw, heading, spin), PI, turn),
      rolling ? 0.02 * [0, 1, 0, -1][floor(frame / 2) % 4] : 0,
    )
    hubs.forEach((h) => (h.rotation.x = (x - z + 0.5 * droid.rotation.y) / 0.14))
    antenna.rotation.x = -2.5 * lean
  }

  // The request: out of the droid's slot, over to a spot on the Speaker's head, into its hand, and tucked away.
  type Request = { printed: number; fly: number; spin?: number; spot?: [number, number]; peel: number; tuck: number }
  const request = ({ printed, fly, spin = 0, spot = [0, 0.4], peel, tuck }: Request) => {
    droid.updateMatrixWorld()
    speaker.updateMatrixWorld()
    droid.localToWorld(from.set(0, 0.5, 0.27))
    head.localToWorld(to.set(0, ...spot))
    arm.localToWorld(at.set(0.7, -0.36, 0.06))
    paper.visible = printed > 0 && tuck < 1
    paper.position.lerpVectors(from, to, fly).lerp(at, peel)
    paper.position.y += 0.45 * sin(PI * fly)
    paper.scale.setScalar(1 - 0.85 * tuck)
    paper.scale.y *= max(0.01, printed)
    paper.rotation.set(-0.15 - 2 * PI * spin * (fly % 1) - 0.3 * (fly - peel), mix(droid.rotation.y, 0.35, fly), 0)
  }

  // What Speaker does, in clay. A plain lump is lobbed at the master key and pressed on it, a copy pushes out of the lump
  // and drops into the raised hand, and the master never leaves its hook. The copy is tossed to the droid. Once it has
  // turned in the lock it is spent: it slumps back into a plain lump, falls off, and is gone by the next visit.
  const forge = (time: number, t: number, visit: number, lob: number, toss: number, lock: number, gone: number) => {
    const { along, phase, pose } = timing(t)
    const splat = phase(lob + 0.37, 0.1),
      emerge = phase(lob + 0.6, 0.35),
      drop = along(lob + 1.35, 0.4),
      handed = along(toss, 0.42),
      inLock = phase(lock, 0.25),
      spent = t >= lock + 0.45
    masters.forEach((m, i) => {
      const hit = i === visit ? phase(lob + 0.37, 0.08) - phase(lob + 0.75, 1.4) : 0
      m.rotation.z = 0.02 * sin((time * PI) / 1.5 + i) + 0.2 * hit * sin((t - lob - 0.37) * 9)
    })
    const master = masters[visit],
      gateX = doors[visit].x
    master.updateMatrixWorld()
    speaker.updateMatrixWorld()
    arm.localToWorld(from.set(0.74, 0.12, 0))
    master.localToWorld(to.set(0, -0.68, 0.22))
    lump.visible = spent ? t < gone + 0.35 : t >= lob - 0.55 && t < lob + 1.2
    lumpColor.copy(plain).lerp(copyColors[visit], spent ? 1 - phase(lock + 0.45, 0.3) : 0)
    if (spent) {
      const slump = phase(lock + 0.45, 0.25),
        fall = along(lock + 0.6, 0.35),
        plop = phase(lock + 0.9, 0.1)
      lump.position.set(gateX + 0.14 + 0.36 * fall, mix(0.85, 0.06, fall * fall), wallZ + 0.24 + 0.4 * fall)
      lump.scale.set(mix(0.8, 1, slump) + 0.5 * plop, mix(1.7, 1, slump) - 0.55 * plop, mix(0.5, 1, slump) + 0.3 * plop)
      lump.scale.multiplyScalar(1 - 0.99 * phase(gone, 0.35))
    } else {
      const p = along(lob, 0.42)
      lump.position.lerpVectors(from, to, p)
      lump.position.y += 0.25 * sin(PI * p)
      lump.scale.set(1 + splat, 1 + 2 * splat, 1 - 0.4 * splat)
      lump.scale.multiplyScalar(max(0.01, phase(lob - 0.55, 0.2) - phase(lob + 0.8, 0.45)))
    }
    claw.rotation.x = 0.3 - 0.9 * pose(0, [toss - 0.3, 1], [lock + 0.6, 0, 0.4])
    droid.updateMatrixWorld()
    claw.localToWorld(at.set(0, 0.22, 0.32))
    copies.forEach((copy, i) => {
      copy.visible = i === visit && t >= lob + 0.6 && !spent
      master.localToWorld(to.set(0, -0.5, mix(0.22, 0.31, emerge)))
      copy.position.lerpVectors(to, made, drop * drop).lerp(at, handed)
      copy.position.lerp(to.set(gateX + 0.14, 0.95, wallZ + 0.2), inLock)
      copy.position.y += 0.5 * sin(PI * handed)
      copy.scale.setScalar(mix(1, 0.62, drop) * (1 - 0.35 * inLock))
      copy.scale.z *= mix(0.2, 1, emerge)
      copy.rotation.set(
        -1.2 * inLock,
        0,
        (1 - drop) * master.rotation.z + 2 * PI * handed + 1.5 * phase(lock + 0.25, 0.2),
      )
    })
  }

  const bulb = (on: boolean) => lamp.material.color.set(on ? 0xff5a4a : 0x7a2438)
  return { kit, fit, timing, room, eyes, drive, request, forge, bulb, speaker, head, arm, droid, top, leds }
}
