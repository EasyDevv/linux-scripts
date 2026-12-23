/**
 * pi-ai credential store backed by the central `auth` store (`dev/auth`).
 *
 * The daemon is the only process that holds provider keys for routing: pi extensions and
 * Claude Code hooks send state, never keys. The file is re-read when its mtime changes, so an
 * `auth login` / `auth set` reaches the daemon without a restart. It is independent of pi's own
 * `auth.json`. `opencode` (Zen: Jev, System One) accepts the same key as `opencode-go`, so it
 * borrows that entry when it has none of its own.
 *
 * OpenRouter is the exception: decision models use their own key, `OPENROUTER_DEC_API_KEY`, so their
 * usage stays apart from chat models on OpenRouter's side. It comes from the environment, else from
 * `~/.config/fish/.env` (systemd does not load fish's variables), read per call so a new key needs no
 * restart. A missing key is an error, never a fall back to the general key.
 *
 * Read-only here: the Go `auth` tool owns writes and OAuth refresh (`auth refresh`).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { CentralAuth } from "../auth/client/central-auth.ts";

/** Provider id → provider whose stored key it may use. */
export const KEY_ALIASES: Readonly<Record<string, string>> = { opencode: "opencode-go" };

export const DECISION_KEY = "OPENROUTER_DEC_API_KEY";
const ENV_FILE = join(homedir(), ".config", "fish", ".env");

/** The decision models' OpenRouter key and where it was found. */
export function decisionKey(
	env: Readonly<Record<string, string | undefined>> = process.env,
	file = ENV_FILE,
): { key: string; from: "env" | "file" } | undefined {
	const fromEnv = env[DECISION_KEY]?.trim();
	if (fromEnv) return { key: fromEnv, from: "env" };
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	const line = new RegExp(`^\\s*(?:export\\s+)?${DECISION_KEY}=(.*)$`, "m").exec(text)?.[1]?.trim();
	const key = line?.replace(/^(["'])(.*)\1$/, "$2");
	return key ? { key, from: "file" } : undefined;
}

export class CentralAuthStore implements CredentialStore {
	constructor(
		private readonly central = new CentralAuth(),
		private readonly aliases: Readonly<Record<string, string>> = KEY_ALIASES,
		private readonly openrouterKey: () => ReturnType<typeof decisionKey> = () => decisionKey(),
	) {}

	/** The stored entry that serves `providerId`: its own, else its alias's. */
	private entryId(providerId: string): string | undefined {
		if (this.central.has(providerId)) return providerId;
		const alias = this.aliases[providerId];
		return alias && this.central.has(alias) ? alias : undefined;
	}

	/** Where a provider's key comes from, for `/health`; never the key itself. */
	origin(providerId: string): string | undefined {
		if (providerId === "openrouter") {
			const found = this.openrouterKey();
			return found && `${found.from}:${DECISION_KEY}`;
		}
		const id = this.entryId(providerId);
		return id ? `auth:${id}` : undefined;
	}

	/** Why the credential file could not be read, for `/health`. */
	get problem(): string | undefined {
		return this.openrouterKey() ? this.central.lastError : `${DECISION_KEY} is not set`;
	}

	async read(providerId: string): Promise<Credential | undefined> {
		if (providerId === "openrouter") {
			const found = this.openrouterKey();
			// Returning undefined would let pi-ai pick up the general OPENROUTER_API_KEY.
			if (!found) throw new Error(`${DECISION_KEY} is not set`);
			return { type: "api_key", key: found.key };
		}
		const id = this.entryId(providerId);
		return id ? ((await this.central.get(id)) as Credential | undefined) : undefined;
	}

	async list(): Promise<readonly CredentialInfo[]> {
		return this.central.list();
	}

	// Read-only: the `auth` tool owns writes. An expired OAuth token is refreshed through it.
	async modify(providerId: string): Promise<Credential | undefined> {
		return this.read(providerId);
	}

	async delete(): Promise<void> {}
}
