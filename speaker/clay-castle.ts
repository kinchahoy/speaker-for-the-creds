// "The front page's castle, in clay: a droid brings a request, gets a temporary key, and one door opens."
// A floor of -99 tells the kit a piece stands on nothing, so it bakes no ground shade into it.
// Sent to the browser on /_speaker/clay only, so `build` may use nothing from outside itself but its argument.
import type { SceneContext, SceneMeta } from 'claymation/stage'
import type { Mesh, MeshStandardMaterial } from 'three'
import type { Bounds, ClayOptions, Shape, Vec3 } from 'claymation/kit'

// One 17 second visit per door, on the same beats as castle.ts. `still` is the grant, for reduced motion.
export const meta: SceneMeta = {
  seconds: 51,
  still: 7.4,
  light: [0xbfb0ff, 1.5, [-2.4, 4.4, 4.2], 0x8f7be0, 0x6a3f6e, 1.5, 0x9fb8ff, 1.2, 1.15],
  set: { backdrop: 0x1a1236, size: 9, pool: 0 },
  lens: { focus: 0.45, band: 0.3, blur: 1.6, vignette: 0.25 },
}

export function build({ THREE, kit, scene, camera, set, aspect }: SceneContext) {
  const { sd, op, piece } = kit
  const { sin, cos, PI, min, max, hypot, abs, round, floor } = Math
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
  const sparkle = keys.map((key) =>
    Array.from({ length: 8 }, () => {
      const dot = star.clone()
      dot.material = key.material
      scene.add(dot)
      return dot
    }),
  )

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

  // The Speaker: a hooded robe, two eyes in the dark, and one arm that takes the request and raises the key.
  const hood = op.carve(
    0.05,
    op.blend(0.12, sd.ellipsoid(0, 1.72, 0, 0.34, 0.38, 0.34), sd.sphere(0, 2.04, -0.12, 0.1)),
    sd.ellipsoid(0, 1.68, 0.3, 0.2, 0.25, 0.24),
  )
  const robe = clay(
    op.blend(0.14, op.folds(sd.cone(0, 0, 0, 0.56, 0.24, 1.55, 0.1), [1, 0, 0], 0.2, 0.03), hood),
    [-0.7, 0, -0.65, 0.7, 2.2, 0.65],
    0x9a4fd0,
    46,
  )
  const face = clay(sd.ellipsoid(0, 1.68, 0.06, 0.2, 0.24, 0.16), [-0.25, 1.4, -0.15, 0.25, 1.96, 0.26], 0x1b1030, 50)
  const speaker = group(robe, face)
  for (const side of [-1, 1]) {
    const eye = flame.clone()
    eye.scale.set(0.5, 0.35, 0.5)
    eye.position.set(side * 0.08, 1.68, 0.2)
    speaker.add(eye)
  }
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
  speaker.add(arm)
  speaker.position.set(-2.3, 0, -0.45)
  speaker.rotation.y = 0.35
  scene.add(speaker)

  // The droid: a printer on tracks.
  const shell = clay(
    op.union(sd.box(0, 0.52, 0, 0.27, 0.3, 0.22, 0.08), sd.box(0, 0.86, 0, 0.21, 0.14, 0.18, 0.07)),
    [-0.32, 0.18, -0.27, 0.32, 1.04, 0.27],
    0xe4def4,
    64,
  )
  const tracks = clay(
    op.union(...[-1, 1].map((s) => sd.box(s * 0.25, 0.14, 0, 0.09, 0.14, 0.3, 0.1))),
    [-0.38, 0, -0.34, 0.38, 0.32, 0.34],
    0x3b2f63,
    60,
  )
  const visor = clay(sd.box(0, 0.87, 0.17, 0.155, 0.085, 0.04, 0.03), [-0.2, 0.75, 0.1, 0.2, 0.99, 0.24], 0x241a45, 90)
  const slot = clay(sd.box(0, 0.56, 0.215, 0.17, 0.03, 0.03, 0.02), [-0.2, 0.5, 0.16, 0.2, 0.62, 0.28], 0x3b2f63, 90)
  const antenna = clay(
    sd.capsule([0, 0.96, 0], [0.03, 1.24, 0], 0.02),
    [-0.05, 0.92, -0.05, 0.09, 1.28, 0.05],
    0x8a74d0,
    90,
  )
  const lamp = flame.clone()
  lamp.scale.setScalar(0.6)
  lamp.position.set(0.03, 1.25, 0)
  const droid = group(shell, tracks, visor, slot, antenna, lamp)
  for (const side of [-1, 1]) {
    const eye = new THREE.Mesh(
      new THREE.SphereGeometry(0.036, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0x7ff3ff }),
    )
    eye.position.set(side * 0.07, 0.87, 0.215)
    droid.add(eye)
  }
  const claw = group(
    clay(
      op.blend(0.03, sd.capsule([0, 0, 0], [0, 0, 0.26], 0.04), sd.sphere(0, 0, 0.3, 0.07)),
      [-0.1, -0.1, -0.06, 0.1, 0.1, 0.4],
      0x8a74d0,
      80,
    ),
  )
  claw.position.set(0.32, 0.56, 0)
  droid.add(claw)
  scene.add(droid)

  const paper = piece(sd.box(0, 0.2, 0, 0.14, 0.2, 0.018, 0.015), [-0.18, -0.03, -0.05, 0.18, 0.43, 0.05], 0xfff3d2, {
    detail: 110,
    lumps: 0.3,
    floor: -99,
    paint: (x, y) => (abs(x) < 0.09 && abs(((y + 0.02) % 0.09) - 0.045) < 0.014 ? 0x6b55a8 : 0xfff3d2),
  })
  scene.add(paper)

  const at = new THREE.Vector3()
  return {
    resize: fit,
    update(time: number, frame: number) {
      const visit = floor(time / 17) % 3,
        t = time % 17
      const { x: gateX } = doors[visit]
      const phase = (start: number, length: number) => kit.ease.inOut(min(1, max(0, (t - start) / length)))

      stars.forEach((s, i) => s.scale.setScalar((frame + i * 17) % 40 < 5 ? 1.7 : 1))
      const flicker = (fire: typeof flame, i: number) => kit.squash(fire, 1 + 0.16 * sin(frame * 2.1 + i * 1.9))
      flicker(candleFlame, 0)
      candleLight.intensity = 5 + 0.5 * sin(frame * 2.1)

      // Torchlight comes up on the one door this key opens; the leaf swings in, then shuts behind the droid.
      const light = phase(7, 0.4) - phase(15, 0.6),
        open = phase(11.2, 0.75) - phase(14.2, 0.75)
      gates.forEach(({ hinge, badge, passage, torches }, i) => {
        const on = i === visit ? light : 0
        torches.forEach((fire, side) => {
          fire.visible = on > 0.2
          flicker(fire, i + side)
        })
        ;(badge.material as MeshStandardMaterial).emissiveIntensity = 0.15 + 0.7 * on
        hinge.rotation.y = i === visit ? -1.75 * open : 0
        passage.visible = i === visit && open > 0
      })
      doorLight.position.set(gateX, 1.9, wallZ + 0.95)
      doorLight.intensity = 6 * light

      const take = phase(4, 0.65),
        read = phase(4.65, 0.6),
        cast = phase(5.6, 0.6) - phase(7.5, 0.6)
      arm.rotation.set(0, -0.35 + 0.15 * take - 0.15 * read, -0.55 + 0.6 * (take - read) + 1.35 * cast)
      speaker.rotation.z = -0.05 * (take - read) + 0.012 * sin(time * PI)

      // The droid rolls in from the right, waits at the desk, then turns and rolls through its door.
      const arrive = phase(0, 3.2),
        travel = phase(8, 3),
        enter = phase(12, 2.4)
      const rolling = (arrive > 0 && arrive < 1) || (travel > 0 && travel < 1) || (enter > 0 && enter < 1)
      droid.visible = t < 14.9
      droid.position.set(
        mix(mix(5.4, -0.75, arrive), gateX, travel),
        rolling ? 0.02 * (frame % 2) : 0,
        mix(mix(0.9, -0.55, travel), wallZ - 1.25, enter),
      )
      droid.rotation.y = -0.95 + phase(7.8, 0.6) * 2.3 + phase(10.6, 0.5) * (PI - 1.35)
      droid.rotation.z = rolling ? 0.025 * sin(frame * 1.7) : 0
      kit.squash(droid, 1 + 0.06 * sin(PI * phase(3, 0.5)) - 0.08 * sin(PI * phase(3.2, 0.7)))
      lamp.visible = frame % 12 < 6
      const lift = phase(7.1, 0.5) - phase(11, 0.5)
      claw.rotation.x = 0.3 - 0.9 * lift

      // The request prints out, crosses to the Speaker's hand, and is folded away once read.
      paper.visible = t >= 3.3 && t < 5.7
      const printed = phase(3.3, 0.65)
      droid.updateMatrixWorld()
      droid.localToWorld(at.set(0, 0.5, 0.27))
      const hold: Vec3 = [-1.45, 1.2, 0.35]
      paper.position.set(
        mix(at.x, hold[0], take),
        mix(at.y, hold[1], take) + 0.25 * sin(PI * take),
        mix(at.z, hold[2], take),
      )
      paper.scale.setScalar(1 - 0.9 * phase(5.35, 0.35))
      paper.scale.y *= max(0.05, printed)
      paper.rotation.set(-0.15, mix(droid.rotation.y, 0.3, take), 0.12 * read)

      // Sparks leave the master key and gather into a copy, which the droid carries to the lock.
      const born = phase(6.4, 0.5),
        carry = phase(7.3, 0.6),
        turn = phase(10.7, 0.5)
      const made: Vec3 = [-1.4, 2.15, 0.4]
      masters.forEach(
        (m, i) =>
          (m.rotation.z =
            i === visit ? 0.16 * sin(t * 9) * (phase(5.6, 0.2) - phase(6.8, 0.8)) : 0.02 * sin(time * PI + i)),
      )
      sparkle.forEach((dots, i) =>
        dots.forEach((dot, n) => {
          const p = min(1, max(0, (t - 5.8 - n / 12) / 0.9)),
            burst = t - 15
          dot.visible = i === visit && ((p > 0 && p < 1) || (burst > 0 && burst < 1))
          if (burst > 0)
            dot.position.set(gateX + cos(n * 0.785) * burst * 0.7, 1.1 + sin(n * 0.785) * burst * 0.7, wallZ + 0.4)
          else
            dot.position.set(
              mix(masters[i].position.x, made[0], p),
              mix(3.0, made[1], p) + 0.3 * sin(PI * p),
              mix(rackZ, made[2], p),
            )
        }),
      )
      claw.updateMatrixWorld()
      claw.localToWorld(at.set(0, 0.22, 0.32))
      copies.forEach((copy, i) => {
        copy.visible = i === visit && born > 0 && t < 11.6
        const lock: Vec3 = [gateX + 0.14, 0.95, wallZ + 0.2]
        copy.position.set(
          mix(mix(made[0], at.x, carry), lock[0], turn),
          mix(mix(made[1], at.y, carry), lock[1], turn),
          mix(mix(made[2], at.z, carry), lock[2], turn),
        )
        copy.scale.setScalar(0.62 * kit.ease.back(born) * (1 - 0.35 * turn))
        copy.rotation.set(-1.2 * turn, 0, 0.1 * sin(frame * 0.9) + 1.5 * phase(11.1, 0.3))
      })
    },
  }
}
