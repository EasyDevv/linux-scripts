// Everything shown comes from this host and goes in as text, never as HTML.
const EVERY_MS = 4000;
const [setup, jobs, past, again, note] = ["#setup", "#jobs", "#past", "#again", "#note"].map((id) =>
	document.querySelector(id),
);
/** The cards on screen, by script. A card stays where it is until the page is opened again: the PC can time a script to
 *  vanish, and the next one must not slide under a finger that is already on its way down. */
const cards = new Map();
let shown = "";
let busy = false;
let lost = false;

const bytes = (text) =>
	Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (letter) => letter.charCodeAt(0));
const text = (buffer) =>
	btoa(String.fromCharCode(...new Uint8Array(buffer)))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replaceAll("=", "");

function make(tag, props = {}, ...children) {
	const { data = {}, ...rest } = props;
	const element = Object.assign(document.createElement(tag), rest);
	Object.assign(element.dataset, data);
	element.append(...children);
	return element;
}

function say(message, tone = "") {
	note.hidden = !message;
	note.className = tone;
	note.textContent = message;
}

async function call(word, body = {}) {
	const reply = await fetch(`/api/${word}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	if (!reply.ok) throw new Error(await reply.text());
	const answer = await reply.json();
	if (answer.error) throw new Error(answer.error);
	return answer;
}

const why = (error) =>
	error.name === "NotAllowedError"
		? "The fingerprint was cancelled. Nothing ran."
		: `${error.message}. Nothing changed.`;

/** One press at a time; the list stays still while the phone asks for the finger. */
async function act(work, done) {
	if (busy) return;
	busy = true;
	for (const button of document.querySelectorAll("button")) button.disabled = true;
	try {
		await work();
		say(done, "good");
	} catch (error) {
		say(why(error), "bad");
	}
	busy = false;
	for (const button of document.querySelectorAll("button")) button.disabled = false;
	shown = "";
	await look();
}

const approve = (job) =>
	act(async () => {
		const { challenge, credential } = await call("ask", { id: job.id });
		const { response } = await navigator.credentials.get({
			publicKey: {
				challenge: bytes(challenge),
				rpId: location.hostname,
				allowCredentials: [{ type: "public-key", id: bytes(credential), transports: ["internal"] }],
				userVerification: "required",
				timeout: 120_000,
			},
		});
		await call("approve", {
			id: job.id,
			client: text(response.clientDataJSON),
			auth: text(response.authenticatorData),
			signature: text(response.signature),
		});
	}, `Approved: ${job.title}`);

const setKey = (code) =>
	act(async () => {
		const { challenge } = await call("ask", { id: "key", code });
		const { response } = await navigator.credentials.create({
			publicKey: {
				challenge: bytes(challenge),
				rp: { id: location.hostname, name: "Server approval" },
				user: { id: crypto.getRandomValues(new Uint8Array(16)), name: "owner", displayName: "Owner" },
				pubKeyCredParams: [{ type: "public-key", alg: -7 }],
				// Not discoverable: Android then keeps the key in this phone's chip and copies it nowhere.
				authenticatorSelection: {
					authenticatorAttachment: "platform",
					residentKey: "discouraged",
					userVerification: "required",
				},
				attestation: "none",
				timeout: 120_000,
			},
		});
		await call("key", {
			code,
			client: text(response.clientDataJSON),
			auth: text(response.getAuthenticatorData()),
			public: text(response.getPublicKey()),
		});
	}, "This phone approves scripts now.");

function keyForm(first) {
	const input = make("input", {
		name: "code",
		autocomplete: "off",
		autocapitalize: "characters",
		spellcheck: false,
		maxLength: 8,
		required: true,
	});
	const form = make(
		"form",
		{},
		make("label", {}, "Code", input),
		make("p", {}, make("button", { className: "main", type: "submit" }, "Use my fingerprint")),
	);
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		void setKey(input.value.trim().toUpperCase());
	});
	return first
		? make(
				"section",
				{ data: { role: "key" } },
				make("h2", {}, "Set up this phone"),
				make("p", { className: "quiet" }, "Enter the one-time code, then touch the sensor."),
				form,
			)
		: make(
				"details",
				{ data: { role: "key" } },
				make("summary", { className: "quiet" }, "Set the fingerprint key again"),
				form,
			);
}

function jobCard(job) {
	const lines = job.script.replace(/\n$/, "").split("\n");
	const until = new Date(job.until * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	const row = make("div", { className: "row" });
	const element = make(
		"section",
		{ data: { role: "job", id: job.id } },
		make("h2", {}, job.title),
		make(
			"p",
			{ className: "quiet" },
			`Runs as root · ${lines.length} ${lines.length === 1 ? "line" : "lines"} · until ${until} · ${job.id.slice(0, 6)}`,
		),
		make("ol", {}, ...lines.map((line) => make("li", {}, make("code", {}, line)))),
		...(job.warning ? [make("p", { className: "warn" }, job.warning)] : []),
		row,
	);
	return { element, row, kind: "" };
}

/** What stands under a script: the buttons, or how it ended. Same height, so nothing below moves. */
function setRow(card, job, state) {
	if (card.kind === state) return;
	card.kind = state;
	if (state !== "open" && state !== "locked") {
		card.row.replaceChildren(
			make("span", { className: "quiet", data: { role: "ended" } }, `No longer waiting: ${state}`),
		);
		return;
	}
	const no = make("button", { type: "button", data: { role: "refuse" } }, "Refuse");
	no.addEventListener("click", () => void act(() => call("refuse", { id: job.id }), `Refused: ${job.title}`));
	const yes = make(
		"button",
		{ className: "main", type: "button", data: { role: "approve" } },
		"Approve with fingerprint",
	);
	yes.addEventListener("click", () => void approve(job));
	card.row.replaceChildren(no, ...(state === "open" ? [yes] : []));
}

function pastRow(job) {
	const tone = job.state === "done" ? "good" : job.state.startsWith("failed") ? "bad" : "quiet";
	const state = make("span", { className: tone }, job.state);
	return make(
		"details",
		{ data: { role: "past" } },
		make("summary", {}, job.title, " · ", state),
		make("pre", {}, job.output || "No output."),
	);
}

function draw(view) {
	document.querySelector("#host").textContent = view.stopped
		? `${view.host} · stopped, open again with: ssh approver@ start`
		: view.host;
	setup.replaceChildren(...(view.key ? [] : [keyForm(true)]));
	if (cards.size === 0) jobs.replaceChildren();
	const waiting = new Set(view.jobs.map((job) => job.id));
	for (const job of view.jobs) {
		if (!cards.has(job.id)) {
			cards.set(job.id, { ...jobCard(job), job });
			jobs.append(cards.get(job.id).element);
		}
		setRow(cards.get(job.id), job, view.key && !view.stopped ? "open" : "locked");
	}
	for (const [id, card] of cards)
		if (!waiting.has(id)) setRow(card, card.job, view.past.find((one) => one.id === id)?.state ?? "expired");
	if (cards.size === 0 && view.key) jobs.append(make("section", { data: { role: "empty" } }, "Nothing waits for you."));
	past.replaceChildren(
		...(view.past.length > 0 ? [make("section", {}, make("h2", {}, "Last day"), ...view.past.map(pastRow))] : []),
	);
	again.replaceChildren(...(view.key ? [keyForm(false)] : []));
}

async function look() {
	if (busy || document.visibilityState !== "visible") return;
	try {
		const view = await call("list");
		const now = JSON.stringify(view);
		// Drawn again only when something changed, so a script never moves under the reader's eyes.
		if (lost) say("");
		lost = false;
		if (busy || now === shown || document.querySelector("input:focus")?.value) return;
		shown = now;
		draw(view);
	} catch (error) {
		shown = "";
		lost = true;
		say(`No answer from this host: ${error.message}`, "bad");
	}
}

document.addEventListener("visibilitychange", () => void look());
setInterval(() => void look(), EVERY_MS);
void look();
