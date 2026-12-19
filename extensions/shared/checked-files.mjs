// Standalone Node module shared by the local workspace and the Teleport worker.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { dirname } from "node:path";

const limit = 8 * 1024 * 1024;

// Paths arrive with the parent resolved by the workspace. Never follow a
// replaced parent or open a special file while checking its contents.
async function checkDirectory(parent, create = false) {
	try {
		if (await realpath(parent) !== parent) throw new Error("Target directory changed.");
	} catch (error) {
		if (!create || error.code !== "ENOENT" || dirname(parent) === parent) throw error;
		await checkDirectory(dirname(parent), true);
		await mkdir(parent);
	}
}

async function openRegular(path, writable) {
	await checkDirectory(dirname(path));
	const entry = await lstat(path);
	if (!entry.isFile() || entry.nlink !== 1) throw new Error("Expected a regular file without links.");
	if (entry.size > limit) throw new Error("File exceeds 8 MiB.");
	return open(path, (writable ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK);
}

async function snapshot(file, maxBytes) {
	const info = await file.stat({ bigint: true });
	if (!info.isFile() || info.nlink !== 1n) throw new Error("Expected a regular file without links.");
	if (info.size > BigInt(Math.min(limit, maxBytes))) throw new Error("Patch file budget exceeded.");
	const content = await file.readFile();
	if (BigInt(content.length) !== info.size) throw new Error("File changed while reading.");
	const version = createHash("sha256")
		.update(`${info.dev}/${info.ino}/${info.mode}/${info.ctimeNs}/`)
		.update(content)
		.digest("hex");
	return { version, content, mode: Number(info.mode) & 0o777 };
}

export async function readSnapshot(path, maxBytes) {
	const file = await openRegular(path, false);
	try {
		return await snapshot(file, maxBytes);
	} finally {
		await file.close();
	}
}

// No cross-file rollback. Distinguish a rejected guard from an I/O failure
// after a mutation started, even if the latter only wrote part of the data.
export async function changeFile(path, change, content) {
	let started = false;
	try {
		if (content && content.length > limit) throw new Error("File exceeds 8 MiB.");
		const create = change.kind === "create";
		if (create) await checkDirectory(dirname(path), true);
		const file = create ? await open(path, "wx", change.mode) : await openRegular(path, change.kind === "update");
		started = create;
		try {
			if (!create && (await snapshot(file, limit)).version !== change.version)
				throw new Error("File changed after validation. Re-read before retrying.");
			if (change.kind === "delete") {
				await unlink(path);
			} else {
				started = true;
				if (!create) await file.truncate(0);
				let offset = 0;
				while (offset < content.length) {
					const { bytesWritten } = await file.write(content, offset, content.length - offset, offset);
					if (!bytesWritten) throw new Error("Incomplete write.");
					offset += bytesWritten;
				}
				if (create && change.mode !== undefined) await file.chmod(change.mode & 0o777);
			}
			started = true;
		} finally {
			await file.close();
		}
		return { status: "applied" };
	} catch (error) {
		return { status: started ? "uncertain" : "failed", reason: error.message };
	}
}
