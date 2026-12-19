/**
 * 대상 건강 — 실패를 사람이 고칠 수 있는 원인으로 나누고, 그 원인에 맞는 만큼만 쉰다.
 *
 * - `signin`: 자격 증명이 없거나 갱신이 거부됐다(`auth`, 401, 403). 사람이 `auth login <provider>`를 해야 하므로
 *   자격 증명 파일이 바뀔 때까지 쉰다(백스톱 `SIGNIN_RETRY_MS`마다 한 번 다시 본다).
 * - `limit`: 요금제 한도(402, 429 + usage limit/quota/credit 문구). 문구에 리셋까지 남은 시간이 있으면 그때까지,
 *   없으면 `LIMIT_RETRY_MS`.
 * - `rate`: 그 밖의 429. `down`: 5xx · 연결 · 첫 바이트 시간 초과. 둘 다 설정의 `cooldownSeconds`.
 * - `rejected`: 그 밖의 4xx(요청 모양). 쉬지 않는다 — 다음 요청은 다를 수 있다.
 *
 * 문제는 그 대상이 한 번 성공하면 지워진다. 쉬는 중인 대상은 시도하지 않으므로 실패 수가 더 쌓이지 않는다.
 */

export type IssueKind = "signin" | "limit" | "rate" | "down" | "rejected";

export type Issue = {
	target: string;
	provider: string;
	kind: IssueKind;
	/** 이 문제가 처음 난 시각(같은 종류가 이어지는 동안 그대로). */
	since: number;
	lastAt: number;
	/** 이어진 실패 수. */
	count: number;
	status: number | string;
	message: string;
	/** 업체가 알려 준 리셋 시각(`limit`). */
	resetsAt?: number;
	/** 사람이 돌릴 명령(`signin`). */
	fix?: string;
	/** 문구에 든 첫 URL(요금제 · 콘솔). */
	link?: string;
	/** `signin`일 때 자격 증명 파일의 mtime: 바뀌면(로그인) 쉬기를 바로 푼다. */
	credentialStamp?: number;
	/** 이때까지 이 대상을 건너뛴다. 0이면 쉬지 않는다. */
	pausedUntil: number;
};

export const SIGNIN_RETRY_MS = 15 * 60_000;
export const LIMIT_RETRY_MS = 30 * 60_000;

/** 심각한 순: 사람이 할 일이 있는 것부터. */
export const KIND_ORDER: IssueKind[] = ["signin", "limit", "down", "rate", "rejected"];

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

/** `resets in 4d 2h` · `try again in 20m` · `retry in 30s` → ms. 없으면 undefined. */
export function parseResetIn(message: string): number | undefined {
	const found = /(?:resets?|try again|retry)(?: again)? in ((?:\s*\d+\s*(?:d|h|m|s)\b)+)/i.exec(message);
	if (!found) return undefined;
	let ms = 0;
	for (const [, n, unit] of found[1]!.matchAll(/(\d+)\s*(d|h|m|s)\b/gi))
		ms += Number(n) * UNIT_MS[unit!.toLowerCase()]!;
	return ms > 0 ? ms : undefined;
}

const LIMIT_WORDS = /usage ?limit|quota|credit|insufficient|billing|exceeded your|plan limit|spend limit|balance/i;

export function classify(
	provider: string,
	status: number | string,
	message: string,
	now = Date.now(),
): Pick<Issue, "kind" | "resetsAt" | "fix" | "link"> {
	const link = /https?:\/\/[^\s"'`)<>]+[^\s"'`)<>.,;]/.exec(message)?.[0];
	if (status === "auth" || status === 401 || status === 403) {
		const fix = /run `([^`]+)`/.exec(message)?.[1] ?? `auth login ${provider}`;
		return { kind: "signin", fix };
	}
	if (status === 402 || (status === 429 && LIMIT_WORDS.test(message))) {
		const left = parseResetIn(message);
		return { kind: "limit", resetsAt: left === undefined ? undefined : now + left, link };
	}
	if (status === 429) return { kind: "rate" };
	if (typeof status === "string" || status >= 500) return { kind: "down" };
	return { kind: "rejected" };
}

/** 이 종류의 문제로 얼마나 쉴지. */
export function pauseFor(issue: Pick<Issue, "kind" | "resetsAt">, cooldownSeconds: number, now = Date.now()): number {
	switch (issue.kind) {
		case "signin":
			return now + SIGNIN_RETRY_MS;
		case "limit":
			return issue.resetsAt && issue.resetsAt > now ? issue.resetsAt : now + LIMIT_RETRY_MS;
		case "rate":
		case "down":
			return cooldownSeconds > 0 ? now + cooldownSeconds * 1000 : 0;
		case "rejected":
			return 0;
	}
}

/** 실패 하나를 반영한 새 문제. 같은 종류면 since · count를 잇는다. */
export function noteFailure(
	previous: Issue | undefined,
	target: string,
	status: number | string,
	message: string,
	cooldownSeconds: number,
	now = Date.now(),
): Issue {
	const provider = target.slice(0, Math.max(0, target.indexOf("/"))) || target;
	const found = classify(provider, status, message, now);
	const same = previous?.kind === found.kind;
	const issue: Issue = {
		target,
		provider,
		...found,
		since: same ? previous.since : now,
		lastAt: now,
		count: same ? previous.count + 1 : 1,
		status,
		message: message.slice(0, 300),
		pausedUntil: 0,
	};
	issue.pausedUntil = pauseFor(issue, cooldownSeconds, now);
	return issue;
}

export function sortIssues(issues: Issue[]): Issue[] {
	return [...issues].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) || b.lastAt - a.lastAt);
}
