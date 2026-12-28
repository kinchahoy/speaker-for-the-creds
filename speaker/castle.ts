// The pixel castle on the front page: castle-beats.ts, drawn with the sprites and torchlight in castle.png's bottom strip.
// Sent to the browser on / only, so `castle` may use nothing from outside itself but its arguments.
import type { Beats, story as Story } from './castle-beats.ts'

export async function castle(beats: Beats, story: typeof Story) {
  const canvas = document.querySelector('canvas')!
  const stage = canvas.getContext('2d')!
  stage.imageSmoothingEnabled = false
  // Everything draws on ctx: the stage, or for a moment the droid's own small canvas, so it shrinks as one picture.
  let ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D = stage
  const small = new OffscreenCanvas(40, 24).getContext('2d')!
  small.translate(20, 24)
  const art = new Image()
  art.src = canvas.dataset.art!
  await art.decode()
  const { round, sin, cos, PI, min, max, abs, floor: down, sqrt } = Math
  const sprite = (sx: number, w: number, h: number, x: number, y: number) =>
    ctx.drawImage(art, sx, 150, w, h, round(x), round(y), w, h)
  const dot = (x: number, y: number, color: string, w = 1, h = 1) => {
    ctx.fillStyle = color
    ctx.fillRect(round(x), round(y), w, h)
  }
  const ink = '#060315',
    gold = '#ffe24e'
  const doors = [
    { x: 168, sx: 140, sy: 150, torches: [154, 180], floor: 83, jewel: 38 },
    { x: 197, sx: 0, sy: 216, torches: [181, 207], floor: 86, jewel: 50 },
    { x: 225, sx: 98, sy: 216, torches: [207, 235], floor: 91, jewel: 63 },
  ]
  function draw(frame: number) {
    const { follow, visit, lit, open, keeper, droid, paper, key } = beats((frame / story.fps) % story.seconds, frame)
    const { x: gate, sx, sy, torches, floor, jewel } = doors[visit]
    ctx.drawImage(art, 0, 0, 240, 150, 0, 0, 240, 150)
    const flame = (x: number, y: number) => sprite(96 + 6 * ((down(frame / 3) + x) % 3), 5, 6, x - 2, y - 5)
    flame(4, 60)
    flame(9, 61)
    // One star or lamp at a time catches the light.
    const spark = down(frame / 30) ** 2 % 5
    if (frame % 30 < 5) sprite(116, 5, 5, [124, 139, 110, 134, 81][spark], [37, 35, 32, 47, 57][spark])

    // Torchlight fades in on the matching door, which then slides into its jamb.
    if (lit) {
      ctx.globalAlpha = lit
      ctx.drawImage(art, sx, sy, 98, 66, 142, 36, 98, 66)
      for (const x of torches) flame(x, visit === 2 ? 62 : 64)
      ctx.globalAlpha = 1
    }
    const arch = new Path2D(`M-6 ${floor}V61L-4 57L0 54L4 57L6 61V${floor}Z`)
    const inDoor = (from: number, y: number, h: number, x: number) => {
      ctx.save()
      ctx.translate(gate, 0)
      ctx.clip(arch)
      ctx.drawImage(art, from, y, 12, h, x, 54, 12, floor - 54)
      ctx.restore()
    }
    const leaf = () => open && open < 1 && inDoor(gate - 6, 54, floor - 54, -6 - round(12 * open))
    if (open) inDoor(128, 46, 28, -6)
    if (droid.enter < 1) leaf()

    // The Speaker: the hood nods, two eyes open in the dark, and the hand rises or points.
    const nod = keeper.nod + 0.15 * keeper.breath > 0.4 ? 1 : keeper.nod < -0.1 ? -1 : 0
    if (nod) {
      if (nod > 0) dot(21, 55, ink, 15)
      ctx.drawImage(art, 21, 55, 15, 16, 21, 55 + nod, 15, 16)
    }
    for (const x of [29, 32]) {
      const wide = keeper.wake > 0.8 ? 1 : 0
      dot(x + round(1.4 * keeper.turn), 65 + nod - wide, keeper.wake > 0.2 ? gold : '#a04020', 2, 1 + wide)
    }
    const rise = round(4 * max(0, keeper.raise))
    const reach = round(12 * max(0, keeper.swing + 0.2))
    dot(37, 70, ink, 12, 10)
    for (let i = 0; i < 5 + reach; i++)
      ctx.drawImage(art, 37 + min(i, 4), 70, 1, 10, 37 + i, 70 - round((rise * min(i, 4)) / 4), 1, 10)
    ctx.drawImage(art, 42, 70, 7, 10, 42 + reach, 70 - rise, 7, 10)

    // The droid is a little tank, nine rows of body on five of tracks. Its visor slides round the body to look about.
    const inside = [gate, floor - 14, 0.55]
    const [x, y, size] = follow(droid.leg, [254, 133, 1], [62, 105, 1], [gate, floor + 4, 0.8], inside)
    if (droid.shown) {
      ctx = small
      ctx.clearRect(-20, -24, 40, 24)
      ctx.save()
      ctx.drawImage(art, 56, 159, 16, 5, -8, -5, 16, 5)
      if (droid.rock) {
        dot(-7, -3, ink, 13)
        for (let i = 0; i < 6; i++) dot(-7 + 2 * i + (down(frame / 2) % 2), -3, '#a26fff')
      }
      if (droid.claw) {
        for (let i = 0; i < 5; i++) dot(6 + i, -7 - round(i * droid.claw), '#a26fff', 2, 2)
        sprite(88, 7, 5, 8, -11 - 5 * droid.claw)
      }
      ctx.translate(round(8 * droid.lean), 0)
      dot(-5, -16, '#fff7c6', 1, 3)
      dot(-6, -18, droid.bulb ? '#ff5a4a' : '#7a2438', 3, 2)
      sprite(56, 16, 9, -8, -14)
      const away = droid.turn > 0.5
      if (!away || droid.look > 2.5) {
        const visor = away ? -3 : round(-3 + 4 * sin(1.25 - droid.look))
        dot(visor, -12, ink, 7, 4)
        if (!droid.blink) for (const eye of [1, 4]) dot(visor + eye, -11, '#22eaff', 2, 2)
      }
      ctx.restore()
      ctx = stage
      const [w, h] = [round((40 * size) / sqrt(droid.squash)), round(24 * size * droid.squash)]
      ctx.save()
      ctx.translate(round(x), round(y))
      if (droid.spin < 0.5) ctx.scale(-1, 1)
      ctx.drawImage(small.canvas, -round(w / 2), -h, w, h)
      ctx.restore()
    }
    if (droid.enter === 1) leaf()

    // The request lands on the face, on the brow like a hat, or under the eyes like a beard.
    if (paper.printed && paper.tuck < 1) {
      const py = [60, 51, 68][visit]
      const h = round(11 * paper.printed * abs(cos(2 * PI * paper.fly)) * (1 - paper.tuck))
      const [left, bottom] = follow(paper.leg, [58, 91], [28, py + 11], [41, 72])
      if (h) ctx.drawImage(art, 77, 150, 8, h, round(left), round(bottom - 9 * paper.hop - h), 8, h)
    }

    // The master key stretches and shakes on its hook.
    if (key.stretch !== 1 || key.knock) {
      const w = round(12 / sqrt(key.stretch))
      dot(jewel - 6, 40, ink, 12, 20)
      ctx.drawImage(art, jewel - 6, 40, 12, 20, jewel - round(w / 2 - 6 * key.knock), 40, w, round(20 * key.stretch))
    }
    if (key.shown) {
      const claw = [x + (droid.spin * 26 - 13) * size, y - 14 * size, 1]
      const [kx, ky, scale] = follow(key.leg, [jewel, 72, 1], [47, 61, 1], claw, [gate, 73, 0.6])
      const [w, h] = [round(13 * scale * (1 - 0.6 * key.twist)), round(20 * scale)]
      const top = round(ky - h - 10 * key.hop - 5 * key.gone)
      ctx.globalAlpha = 1 - key.gone
      ctx.drawImage(art, 56 + visit * 14, 174, 13, 20, round(kx - w / 2), top, w, h)
      ctx.globalAlpha = 1
    }
  }

  // Start at the desk, on any of the three visits. Reduced motion shows the grant instead.
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return draw(story.still * story.fps)
  let frame = (3.2 + story.visit * down(3 * Math.random())) * story.fps
  draw(frame)
  let timer: number
  const play = () => {
    clearInterval(timer)
    if (!document.hidden) timer = window.setInterval(() => draw(++frame), 1000 / story.fps)
  }
  document.addEventListener('visibilitychange', play)
  play()
}
