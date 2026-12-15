// Sent to the browser on / only. The bottom strip of castle.png holds the sprites and torchlight for each door.
export async function castle() {
  const canvas = document.querySelector('canvas')!
  const ctx = canvas.getContext('2d')!
  ctx.imageSmoothingEnabled = false
  const art = new Image()
  art.src = canvas.dataset.art!
  await art.decode()
  const { round, sin, min, max } = Math
  const sprite = (sx: number, w: number, h: number, x: number, y: number) =>
    ctx.drawImage(art, sx, 150, w, h, round(x), round(y), w, h)
  const dot = (x: number, y: number, color: string, w = 1, h = 1) => {
    ctx.fillStyle = color
    ctx.fillRect(round(x), round(y), w, h)
  }
  const ink = '#060315',
    gold = '#ffe24e'
  const doors = [
    { x: 168, sx: 140, sy: 150, torches: [154, 180], floor: 83, jewel: 38, color: '#22eaff' },
    { x: 197, sx: 0, sy: 216, torches: [181, 207], floor: 86, jewel: 50, color: '#ff344f' },
    { x: 225, sx: 98, sy: 216, torches: [207, 235], floor: 91, jewel: 63, color: '#45f646' },
  ]
  let door = 0
  function draw(frame: number) {
    if (frame % 204 === 0) door = (door + (Math.random() < 0.5 ? 1 : 2)) % doors.length
    const { x: gate, sx, sy, torches, floor, jewel, color } = doors[door]
    const tick = frame % 204,
      t = tick / 12
    const phase = (start: number, duration: number) => min(1, max(0, (t - start) / duration))
    ctx.drawImage(art, 0, 0, 240, 150, 0, 0, 240, 150)
    const flame = (x: number, y: number) => sprite(96 + 6 * ((Math.floor(tick / 3) + x) % 3), 5, 6, x - 2, y - 5)
    flame(4, 60)
    flame(9, 61)
    if (tick % 55 > 1) sprite(132, 4, 2, 28, 64)
    if (tick % 72 < 18) dot(136, 49, gold)
    if (tick % 87 < 9) dot(83, 59, gold, 2)
    const twinkle = (x: number, y: number, age: number) => {
      if (age < 0 || age > 6) return
      if (age >= 2 && age <= 4) {
        dot(x - 1, y, '#a26fff', 3)
        dot(x, y - 1, '#a26fff', 1, 3)
      }
      dot(x, y, '#fff7c6')
    }
    const beat = frame % 96
    if (frame % 192 < 96) twinkle(126, 39, beat)
    else {
      twinkle(141, 37, beat)
      twinkle(112, 34, beat - 2)
    }

    // Fade in the matching torchlight, then slide the door into its jamb.
    const light = phase(7, 0.4) - phase(15, 0.6)
    if (light) {
      ctx.globalAlpha = light
      ctx.drawImage(art, sx, sy, 98, 66, 142, 36, 98, 66)
      for (const x of torches) flame(x, door === 2 ? 62 : 64)
      ctx.globalAlpha = 1
    }
    const open = phase(11.2, 0.75) - phase(14.2, 0.75)
    const arch = new Path2D(`M-6 ${floor}V61L-4 57L0 54L4 57L6 61V${floor}Z`)
    if (open) {
      ctx.save()
      ctx.translate(gate, 0)
      ctx.clip(arch)
      ctx.drawImage(art, 128, 46, 12, 28, -6, 54, 12, floor - 54)
      ctx.restore()
    }

    // The droid prints a request. The Speaker takes it, reads it and raises a hand.
    const take = phase(4, 0.65),
      read = phase(4.65, 0.6),
      cast = phase(5.6, 0.6) - phase(7, 0.6)
    const reach = round(3 * (take - read)),
      rise = round(4 * cast - 2 * (take - read))
    dot(37, 70, ink, 12, 10)
    for (let i = 0; i < 5 + reach; i++)
      ctx.drawImage(
        art,
        37 + Math.floor((i * 5) / (5 + reach)),
        70,
        1,
        10,
        37 + i,
        70 - round((rise * i) / (4 + reach)),
        1,
        10,
      )
    ctx.drawImage(art, 42, 70, 7, 10, 42 + reach, 70 - rise, 7, 10)
    if (t >= 3.3 && t < 5.7) {
      const h = round(11 * phase(3.3, 0.65))
      if (h) sprite(77, 8, h, 49 - 3 * take - 6 * read, 91 - h - 5 * take)
    }

    const arrive = phase(0, 3.2),
      travel = phase(8, 3),
      approach = phase(12, 1),
      enter = phase(13, 1.9)
    const x = round(254 - 192 * arrive + (gate - 74) * travel + 12 * approach)
    const y = round(133 - 28 * arrive + (floor - 98) * travel - 7 * approach - 14 * enter)
    if (enter < 1 || open) {
      ctx.save()
      ctx.translate(x, y)
      const size = 1 - 0.2 * travel - 0.18 * approach - 0.4 * enter
      ctx.scale(t < 7.5 ? -size : size, size)
      dot(-11, -1, ink, 22)
      const moving = arrive < 1 || (travel > 0 && travel < 1) || approach > 0
      dot(-5, -25, '#fff7c6', 1, 5)
      dot(-5, -26, tick % 12 < 3 ? gold : ink, 2, 2)
      sprite(56, 18, 22, -9, -22)
      if (moving) for (let i = 0; i < 5; i++) dot(-8 + i * 3 + (tick % 3), -2, '#a26fff')
      const lift = phase(6.5, 0.5) - phase(11, 0.5)
      for (let i = 0; i <= 6; i++) dot(6 + i, -10 - round(i * lift), '#a26fff', 2, 2)
      sprite(88, 7, 5, 10, -14 - 6 * lift)
      ctx.restore()
    }

    // Close the door in front of the receding droid.
    if (open && open < 1) {
      ctx.save()
      ctx.translate(gate, 0)
      ctx.clip(arch)
      ctx.drawImage(art, gate - 6, 54, 12, floor - 54, -6 - round(12 * open), 54, 12, floor - 54)
      ctx.restore()
    }

    // A copy comes off the matching master key and shrinks into the lock.
    if (t >= 5.8 && t < 7.5)
      for (let i = 0; i < 8; i++) {
        const p = phase(5.8 + i / 12, 1.05)
        if (p > 0 && p < 1) dot(jewel + (56 - jewel) * p, 46 + 20 * p - 5 * sin(p * 3.14), color, 2, 2)
      }
    if (t >= 6.8 && t < 11.6) {
      const carry = phase(7.5, 0.5),
        lock = phase(10.5, 0.65)
      const kx = round(56 + 19 * carry + (gate - 75) * travel)
      const ky = round(60 + 6 * carry + (floor - 92) * travel)
      if (lock < 1) {
        ctx.drawImage(
          art,
          56 + door * 14,
          174,
          13,
          20,
          kx - round(6 * (1 - lock)),
          round(ky + (74 - ky) * lock),
          round(13 * (1 - lock)),
          round(20 * (1 - lock)),
        )
        if (!lock && tick % 12 < 6) sprite(116, 5, 5, kx + (tick % 24 < 12 ? -9 : 5), ky)
      } else sprite(116, 5, 5, gate - 2, 72)
    }
    if (t >= 15 && t < 16)
      for (let i = 0; i < 8; i++) dot(gate + sin(i * 7) * 10 * (t - 15), 61 + i * (t - 15) * 2, color)
  }

  // Start at the request. Reduced motion shows the grant instead.
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return draw(88)
  let frame = 38
  draw(frame)
  let timer: number
  const play = () => {
    clearInterval(timer)
    if (!document.hidden) timer = window.setInterval(() => draw(++frame), 1000 / 12)
  }
  document.addEventListener('visibilitychange', play)
  play()
}
