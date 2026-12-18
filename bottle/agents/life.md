---
label: "Life: a standing agent that checks in every three hours"
limits: { cpus: 2, memoryMiB: 2048, rootfsGiB: 8, workGiB: 20, maxRuntimeHours: 168, maxModelRequests: 3000 }
want: ["group:research"]
duration: 30d
schedule: "0 */3 * * *"
mode: resume
compactAt: 100000
---
Check in: read your notes in /space/current, do what is due, record what you did and what is next in the same folder, and stop.
