// Sent to the browser on / only. The bottom strip of castle.png holds the dark arch and sprites.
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
  const gold = '#ffe24e',
    cyan = '#22eaff',
    ink = '#060315'
  function draw(t: number) {
    const phase = (start: number, duration: number) => min(1, max(0, (t - start) / duration))
    const tick = Math.floor(t * 12)
    ctx.drawImage(art, 0, 0, 240, 150, 0, 0, 240, 150)
    const flame = (x: number, y: number) => sprite(96 + 6 * ((Math.floor(tick / 3) + x) % 3), 5, 6, x - 2, y - 5)
    flame(4, 60)
    flame(9, 61)
    if (tick % 55 > 1) sprite(132, 4, 2, 28, 64)
    if (tick % 72 < 18) dot(136, 49, gold)
    if (tick % 87 < 9) dot(83, 59, gold, 2)

    // The doorway lights with the grant. Slide the door aside to reveal the night beyond.
    const light = phase(6, 0.4) - phase(15, 0.6)
    if (light < 1) {
      ctx.globalAlpha = 1 - light
      sprite(0, 52, 44, 136, 47)
      ctx.globalAlpha = 1
    }
    if (light > 0.5) {
      flame(154, 64)
      flame(180, 63)
    }
    const open = phase(11.2, 0.75) - phase(14.2, 0.75)
    if (open) {
      ctx.save()
      ctx.clip(new Path2D('M162 83V62L164 58L168 55L172 58L174 62V83Z'))
      ctx.drawImage(art, 128, 46, 12, 28, 162, 55, 12, 28)
      ctx.drawImage(art, 162, 55, 12, 28, 162 - round(12 * open), 55, 12, 28)
      ctx.restore()
    }

    // Roll up to the lectern, turn, then follow the perspective of the flags.
    const arrive = phase(0, 3.5),
      travel = phase(7.5, 3.5),
      enter = phase(12, 1.6)
    const x = round(252 - 193 * arrive + 97 * travel + 12 * enter)
    const y = round(135 - 30 * arrive - 15 * travel - 7 * enter)
    const lift = phase(3.7, 0.6) - phase(11, 0.5)
    if (enter < 1) {
      ctx.save()
      ctx.translate(x, y)
      const size = 1.25 - 0.25 * arrive - 0.25 * travel - 0.75 * enter
      ctx.scale(t < 3.7 ? -size : size, size)
      dot(-10, -1, ink, 20)
      const moving = arrive < 1 || (travel > 0 && travel < 1) || enter > 0
      const tip = round(-5 + sin(t * 5) * (moving ? 1 : 0))
      dot(-5, -18, '#fff7c6', 1, 6)
      dot(tip, -19, gold, 1, 2)
      sprite(60, 16, 14, -8, -14)
      if (moving) for (let i = 0; i < 4; i++) dot(-6 + i * 3 + (tick % 3), -2, '#9560ff')
      for (let i = 0; i <= 8; i++) dot(4 + i, -6 - round(i * lift), '#a26fff', 2, 2)
      sprite(124, 7, 5, 10, -10 - 8 * lift)
      ctx.restore()
    }

    // Sparks come from the original. The last grain falls just as the door shuts.
    if (t >= 4 && t < 6.5) {
      for (let i = 0; i < 10; i++) {
        const p = phase(4 + i / 12, 1.6)
        if (p > 0 && p < 1) sprite(116, 5, 5, 36 + 26 * p, 44 + 23 * p - 7 * sin(p * 3.14))
      }
    }
    if (t >= 5.6 && t < 15) {
      const kx = round(64 + 8 * phase(6.5, 1) + 96 * travel),
        ky = round(67 + 4 * phase(6.5, 1) - 8 * travel + sin(4 * t))
      sprite(80, 13, 16, kx - 6, ky)
      const sand = Math.floor(phase(6, 9) * 4)
      for (let i = 0; i < sand; i++) {
        dot(kx - 2 + i, ky + 3 + i, ink, 5 - 2 * i)
        dot(kx - 2 + i, ky + 7 - i, gold, 5 - 2 * i)
      }
      if (sand < 3) dot(kx, ky + 4 + (tick % 4), gold)
    }
    if (t >= 15 && t < 16)
      for (let i = 0; i < 8; i++) dot(168 + sin(i * 7) * 10 * (t - 15), 68 + i * (t - 15) * 2, cyan)
  }

  // Start with the handoff so even a short visit sees the story.
  let frame = 73
  draw(6.5)
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return
  let timer: number
  const play = () => {
    clearInterval(timer)
    if (!document.hidden) timer = window.setInterval(() => draw((++frame % 204) / 12), 1000 / 12)
  }
  document.addEventListener('visibilitychange', play)
  play()
}
