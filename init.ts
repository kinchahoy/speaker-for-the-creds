// `mise run init speaker | bottle [flags]`: first-time setup. Every flag is declared here once; --help prints them.
import { homedir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { initBottle } from "./bottle/init.ts";
import { initPacks } from "./speaker/packs.ts";
import { initSpeaker, installDir } from "./speaker/init.ts";

const program = new Command("mise run init").description("First-time setup, once per machine: speaker, then bottle. Scripts pass --yes and the flags.");

program
  .command("speaker")
  .description("owner password, the address others reach this machine at, and speaker/.env")
  .option("--yes", "take every default, so scripts never prompt (needs --password-stdin)")
  .option("--data-dir <dir>", "where speaker keeps its data (keys, settings)", join(homedir(), ".local", "share", "speaker"))
  .option("--port <n>", "web port: the admin page and agents use it", "3000")
  .option("--proxy-port <n>", "secrets proxy port: agents send HTTPS here to use secrets", "3128")
  .option("--ssh-port <n>", "SSH jump server port: SSH and folders go through it", "2222")
  .option("--address <ip>", "address agents and VMs use to reach this machine (default: its LAN address)")
  .option("--public-url <url>", "URL opened in the browser, when speaker is behind a reverse proxy")
  .option("--trusted-proxy <ip>", "the reverse proxy's IP address or name")
  .option("--unlock <how>", "how speaker unlocks after a restart: password, keyfile, tpm or keychain (default: password)")
  .option("--password-stdin", "read the owner password from standard input")
  .option("--env-path <file>", "where to write the settings", join(installDir(), ".env"))
  .action(initSpeaker);

program
  .command("packs")
  .description("install packs (agent files, speaker resources, bottle plugins) into the install folder (SPEAKER_HOME, default ~/speaker)")
  .option("--yes", "take every default: the local-folder pack, sharing <install folder>/shared")
  .option("--dir <dir>", "the install folder")
  .option("--packs <ids>", "comma-separated pack ids, such as local-folder,obsidian")
  .option("--folder <dir>", "local-folder pack: the folder to share")
  .option("--address <ip>", "local-folder pack: this machine's address as speaker reaches it (default: its LAN address)")
  .action(initPacks);

program
  .command("bottle")
  .description("host checks and ~/.bottle/config.json (BOTTLE_HOME moves it)")
  .option("--yes", "take every default, so scripts never prompt (needs --speaker-url and --model-endpoint)")
  .option("--speaker-url <url>", "speaker's URL from this machine: http://127.0.0.1:3000 when speaker runs here, else e.g. http://192.168.1.10:3000")
  .option("--model-endpoint <host:port>", "the local model server, an OpenAI-compatible host:port, or none for hosted models only")
  .option("--model-api-key <key>", "the local model server's API key, if it demands one")
  .option("--model <id>", "the model to use (needed under --yes when the server lists several)")
  .option("--link", "link bottle into ~/.local/bin, so it runs from any folder (the Herdr mod needs it)")
  .action(initBottle);

try {
  await program.parseAsync();
} catch (error) {
  console.error(`error: ${(error as Error).message}`);
  process.exitCode = 1;
}
