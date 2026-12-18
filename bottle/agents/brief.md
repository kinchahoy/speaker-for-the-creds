---
label: "Brief: a weekday-morning summary of what is new on a topic"
limits: { cpus: 2, memoryMiB: 2048, rootfsGiB: 8, workGiB: 20, maxRuntimeHours: 2, maxModelRequests: 300 }
want: ["group:research"]
duration: 2h
schedule: "30 7 * * 1-5"
mode: fresh
---
Summarize what is new this week on the topic named in /space/current/topic.md into /space/current/digest.md, with links, then stop.
