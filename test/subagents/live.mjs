// Credential-free TUI acceptance against an isolated local Docker image.
// PI_CHECKOUT=/path/to/pi PI_BACKGROUND_DOCKER_IMAGE="$IMAGE_ID" node test/subagents/live.mjs
// Image requirements: Node, sshd, and a teleport user (uid 10001). WAIT_RUNTIME=node selects Node.
import fs from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { ContainerFixture } from "../background-work/scripts/container.mjs";

if (!process.env.PI_CHECKOUT) throw new Error("PI_CHECKOUT must name the harness checkout");
const root = resolve(process.env.PI_CHECKOUT);
const ext = fileURLToPath(new URL("../../extensions", import.meta.url));
const base = fs.mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "pi-wait-live-"));
const socket = join(base, "tmux.sock");
const runtime = process.env.WAIT_RUNTIME || "bun";
const q = (s) => `'${s.replaceAll("'", "'\\''")}'`;
const exec = (command, args) => execFileSync(command, args, { encoding: "utf8", timeout: 30000 }).trim();
const tmux = (...args) => exec("tmux", ["-f", "/dev/null", "-S", socket, ...args]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (text) => {
	console.log(text);
	fs.appendFileSync(join(base, "acceptance.log"), text + "\n");
};
const records = () =>
	fs.existsSync(join(base, "audit.jsonl"))
		? fs.readFileSync(join(base, "audit.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
		: [];
const parent = () => records().filter((e) => !e.child);
const count = (event) => parent().filter((e) => e.event === event).length;
const capture = () => tmux("capture-pane", "-p", "-t", "waits", "-S", "-150");
const enter = (text) => {
	tmux("send-keys", "-t", "waits", "-l", text);
	tmux("send-keys", "-t", "waits", "Enter");
};
async function wait(check, label, limit = 30000) {
	const until = Date.now() + limit;
	while (Date.now() < until) {
		if (check()) return;
		await sleep(100);
	}
	throw Error("Timeout: " + label + "\n" + capture());
}
const container = new ContainerFixture(base);
try {
	const paths = JSON.parse(fs.readFileSync(join(root, "tsconfig.json"), "utf8")).compilerOptions.paths;
	const config = join(base, "tsconfig.json");
	fs.writeFileSync(
		config,
		JSON.stringify({
			extends: join(root, "tsconfig.json"),
			compilerOptions: {
				paths: {
					...Object.fromEntries(
						Object.entries(paths).map(([name, entries]) => [name, entries.map((entry) => resolve(root, entry))]),
					),
					typebox: [join(root, "packages/coding-agent/node_modules/typebox/build/index.mjs")],
				},
			},
		}),
		{ mode: 0o600 },
	);
	container.start();
	const info = JSON.parse(container.docker("inspect", container.id))[0];
	fs.writeFileSync(
		join(base, "security.json"),
		JSON.stringify({
			readonly: info.HostConfig.ReadonlyRootfs,
			network: info.HostConfig.NetworkMode,
			mounts: info.Mounts,
			user: container.exec("id -u"),
			limits: { memory: info.HostConfig.Memory, pids: info.HostConfig.PidsLimit },
		}),
	);
	assert.equal(container.exec("id -u").trim(), "10001");
	assert.equal(info.HostConfig.NetworkMode, "none");
	assert(info.Mounts.every((mount) => mount.Type === "tmpfs"));
	for (const name of ["home/.ssh", "agent", "workspace", "tmp"])
		fs.mkdirSync(join(base, name), { recursive: true, mode: 0o700 });
	fs.copyFileSync(container.config, join(base, "home/.ssh/config"));
	fs.writeFileSync(
		join(base, "agent/settings.json"),
		JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }),
	);
	fs.writeFileSync(join(base, "workspace/host-only.txt"), "Host decoy must stay unchanged\n");
	const fixture = fileURLToPath(new URL("./provider.ts", import.meta.url));
	const env = {
		PATH: process.env.PATH,
		HOME: join(base, "home"),
		TMPDIR: join(base, "tmp"),
		XDG_CONFIG_HOME: join(base, "home/.config"),
		PI_CODING_AGENT_DIR: join(base, "agent"),
		PI_OFFLINE: "1",
		TSX_TSCONFIG_PATH: config,
		TERM: "xterm-256color",
		LANG: "en_US.UTF-8",
		WAIT_AUDIT: join(base, "audit.jsonl"),
		WAIT_CLEANUP_RELEASE: join(base, "cleanup-release"),
	};
	const invocation =
		runtime === "node"
			? [
					process.execPath,
					"--import",
					root + "/node_modules/tsx/dist/esm/index.mjs",
					"--import",
					root + "/packages/coding-agent/src/experimental/source-resolver.ts",
				]
			: [exec("which", ["bun"]), "--tsconfig-override", config];
	const args = [
		...invocation,
		root + "/packages/coding-agent/src/cli.ts",
		"--zdr-client",
		"--no-extensions",
		"--no-skills",
		"--no-context-files",
		"--no-prompt-templates",
		"--no-mcp",
		"--no-themes",
		"--model",
		"wait-fixture/test",
		"--thinking",
		"off",
		"--extension",
		fixture,
		"--extension",
		ext + "/teleport/index.ts",
		"--extension",
		ext + "/background-work/index.ts",
		"--extension",
		ext + "/subagents/index.ts",
		"--teleport",
		"background-fixture:/workspace",
	];
	const command = [
		"exec",
		"/usr/bin/env",
		"-i",
		...Object.entries(env).map(([key, value]) => key + "=" + value),
		...args,
	]
		.map(q)
		.join(" ");
	tmux(
		"new-session",
		"-d",
		"-s",
		"waits",
		"-c",
		join(base, "workspace"),
		"-x",
		"110",
		"-y",
		"38",
		"zsh -f -c " + q(command),
	);
	tmux("set-option", "-w", "-t", "waits:0", "remain-on-exit", "on");
	await wait(() => capture().includes("WAIT_FIXTURE_READY") && count("workspace_ready") > 0, "startup");
	log(runtime + ": secure Docker Teleport TUI ready; nonroot, read-only root, no network or host mounts");
	async function reset() {
		container.exec("touch /workspace/release");
		fs.writeFileSync(join(base, "cleanup-release"), "release");
		await sleep(300);
		const readyBefore = count("workspace_ready");
		enter("/new");
		await wait(() => count("workspace_ready") > readyBefore, "new workspace readiness");
		container.exec("rm -f /workspace/release");
		fs.rmSync(join(base, "cleanup-release"), { force: true });
	}
	async function settledAfter(before) {
		await wait(() => count("settled") > before, "parent settlement", 45000);
	}
	async function runCase(prompt, action) {
		const before = count("settled"),
			tools = count("tool_start");
		enter(prompt);
		await wait(
			() =>
				parent()
					.slice()
					.reverse()
					.some((e) => e.event === "tool_start" && (e.name === "subagent_wait" || e.name === "subagent_cancel")) ||
				count("tool_start") >= tools + (prompt.includes("PARALLEL") ? 2 : 1),
			"wait admission",
		);
		await action(before);
		await settledAfter(before);
	}
	await runCase("RUN_FOREGROUND_REWAIT", async () => {
		await wait(
			() => records().some((e) => e.child && e.event === "tool_start" && e.name === "bash"),
			"remote child Bash",
		);
		tmux("send-keys", "-t", "waits", "C-b");
	});
	let ended = parent().filter((e) => e.event === "tool_end");
	assert(ended.some((e) => e.name === "subagent" && e.outcome === "released"));
	assert(ended.some((e) => e.name === "subagent_wait" && e.outcome === "skipped" && e.duration < 1000));
	log(runtime + ": Ctrl+B released foreground launch and the skipped retry ended the run");
	container.exec("touch /workspace/release");
	await wait(
		() =>
			parent().some(
				(e) => e.event === "tool_end" && e.name === "subagent_wait" && e.text.includes("REMOTE_CHILD_OK 10001"),
			),
		"remote result collection",
	);
	log(runtime + ": released child completed remotely and its result was collected automatically");
	await reset();
	const parallelBefore = parent().filter((e) => e.event === "tool_end" && e.name === "subagent").length;
	await runCase("RUN_PARALLEL", async () => {
		await wait(
			() => records().filter((e) => e.child && e.event === "tool_start" && e.name === "bash").length >= 3,
			"parallel child execution",
		);
		tmux("send-keys", "-t", "waits", "C-b");
	});
	assert.equal(
		parent()
			.filter((e) => e.event === "tool_end" && e.name === "subagent")
			.slice(parallelBefore)
			.filter((e) => e.outcome === "released").length,
		2,
	);
	log(runtime + ": one Ctrl+B released both parallel foreground launches");
	await reset();
	const beforeSteer = count("settled"),
		steeringWaits = parent().filter((e) => e.event === "tool_start" && e.name === "subagent_wait").length;
	enter("RUN_STEER");
	await wait(
		() => parent().filter((e) => e.event === "tool_start" && e.name === "subagent_wait").length > steeringWaits,
		"steering wait",
	);
	enter("NEW_REQUEST");
	await settledAfter(beforeSteer);
	assert(parent().some((e) => e.event === "tool_end" && e.outcome === "steering"));
	assert(capture().includes("NEW_REQUEST_RECEIVED"));
	log(runtime + ": steering released the join and reached the next inference");
	await reset();
	const beforeMessage = count("settled");
	enter("RUN_MESSAGE");
	await settledAfter(beforeMessage);
	assert(parent().some((e) => e.event === "tool_end" && e.text.includes("USEFUL_FINDING")));
	log(runtime + ": child finding ended the foreground join while child execution continued");
	await reset();
	const beforeCancel = count("settled");
	enter("RUN_CANCEL");
	await wait(() => parent().some((e) => e.event === "cleanup_started"), "held cancellation cleanup");
	tmux("send-keys", "-t", "waits", "C-b");
	await settledAfter(beforeCancel);
	assert(
		parent().some(
			(e) =>
				e.event === "tool_end" &&
				e.name === "subagent_cancel" &&
				e.outcome === "released" &&
				e.text.includes("Cancellation continues"),
		),
	);
	enter("/subagents");
	await sleep(300);
	tmux("send-keys", "-t", "waits", "Escape");
	await sleep(200);
	assert(!capture().includes("choose ·"));
	fs.writeFileSync(join(base, "cleanup-release"), "release");
	log(runtime + ": cancel wait released during held cleanup and panel remained closable");
	await reset();
	const beforeDeadline = count("settled");
	enter("RUN_WAIT_REWAIT");
	await settledAfter(beforeDeadline);
	const timeouts = parent().filter(
		(e) => e.event === "tool_end" && e.name === "subagent_wait" && e.outcome === "timeout",
	);
	assert(timeouts.some((e) => e.duration >= 29000 && e.duration < 33000));
	assert(parent().some((e) => e.event === "tool_end" && e.name === "subagent_wait" && e.outcome === "skipped"));
	log(runtime + ": the wait reached its deadline and the skipped retry ended the run");
	await reset();
	const waitsBefore = parent().filter((e) => e.event === "tool_start" && e.name === "subagent_wait").length;
	enter("RUN_ESCAPE");
	await wait(
		() => parent().filter((e) => e.event === "tool_start" && e.name === "subagent_wait").length > waitsBefore,
		"Escape wait",
	);
	const escaped = count("settled");
	tmux("send-keys", "-t", "waits", "Escape");
	await settledAfter(escaped);
	const newTopic = count("settled");
	enter("NEW_TOPIC");
	await settledAfter(newTopic);
	const starts = count("start");
	container.exec("touch /workspace/release");
	await sleep(2500);
	assert.equal(count("start"), starts);
	log(runtime + ": Escape muted old completion across a new topic");
	await reset();
	const beforeBackground = count("settled");
	enter("RUN_BACKGROUND_REWAIT");
	await settledAfter(beforeBackground);
	const backgroundWaits = parent().filter((event) => event.event === "tool_end" && event.name === "background_wait");
	assert.deepEqual(backgroundWaits.map((event) => event.outcome), ["timeout", "skipped"]);
	assert(backgroundWaits[0].duration >= 29_000 && backgroundWaits[0].duration < 33_000);
	assert(capture().includes("wait skipped"));
	container.exec("touch /workspace/release");
	await settledAfter(beforeBackground + 1);
	assert(capture().includes("JOB_COMPLETION_RECEIVED"));
	assert.equal(parent().filter((event) => event.event === "request" && event.text.includes("REMOTE_JOB_OK 10001")).length, 1);
	log(runtime + ": a skipped background wait ended polling and remote completion woke the agent once");
	fs.writeFileSync(join(base, "screen.txt"), capture());
	assert.equal(fs.readFileSync(join(base, "workspace/host-only.txt"), "utf8"), "Host decoy must stay unchanged\n");
} finally {
	try {
		fs.writeFileSync(join(base, "cleanup-release"), "release");
		container.exec("touch /workspace/release");
	} catch {}
	try {
		fs.writeFileSync(join(base, "last-screen.txt"), capture());
		tmux("send-keys", "-t", "waits", "Escape");
		await sleep(200);
		tmux("send-keys", "-t", "waits", "C-d");
		await sleep(1000);
	} catch {}
	try {
		tmux("kill-server");
	} catch {}
	container.close();
	fs.rmSync(base, { recursive: true, force: true });
}
