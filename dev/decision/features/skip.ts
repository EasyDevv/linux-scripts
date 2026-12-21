/**
 * The skip rules every prompt feature shares: a slash command, an acknowledgement, or a short
 * continuation with history. Kept in its own module so find_skill and find_tool apply the same
 * rules without depending on the retired prompt routing feature.
 */

export interface SkipInput {
	prompt: string;
	history?: string;
}

const ACK =
	/^(y|yes|yeah|yep|ok|okay|sure|continue|go on|go ahead|do it|proceed|nice|thanks|thank you|ty|ㅇㅇ|ㅇㅋ|응|네|예|좋아|계속|진행|고마워|감사)[.!~]*$/i;
const MIN_CONTINUATION_CHARS = 12;

export function skipReason(input: SkipInput): string | undefined {
	const text = input.prompt.trim();
	if (!text) return "empty";
	// `/name args` is a command; `/design/draft …` or `/home/…` is a path.
	if (/^\/[^\s/]+(?:\s|$)/.test(text)) return "slash command";
	if (ACK.test(text)) return "acknowledgement";
	if (text.length < MIN_CONTINUATION_CHARS && input.history) return "short continuation";
	return undefined;
}
