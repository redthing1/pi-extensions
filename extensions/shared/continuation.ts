import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Bus = Pick<ExtensionAPI, "events">;
export type Producer = "job" | "child";
export interface Delivery {
	kind: Producer;
	id: string;
}

const QUERY = "rt1.delivery.query";
const RECEIVED = "rt1.delivery.received";
const MUTED = "rt1.delivery.muted";
const QUIET = "rt1.completion.quiet";

// Delivery stays with the producer. Report receipts only after Pi commits them.
export function registerProducer(pi: Bus, kind: Producer, pending: (id: string) => boolean) {
	pi.events.on(QUERY, (value) => {
		const query = value as Delivery & { available: boolean };
		if (query.kind === kind && pending(query.id)) query.available = true;
	});
	return {
		received(id: string) {
			pi.events.emit(RECEIVED, { kind, id });
		},
		muted(source?: "ui_interrupt" | "command") {
			// Pi delivers the interrupt directly. A second mute could pause the wait first.
			if (source !== "ui_interrupt") pi.events.emit(MUTED, kind);
		},
	};
}

export function canDeliver(pi: Bus, delivery: Delivery): boolean {
	const query = { ...delivery, available: false };
	pi.events.emit(QUERY, query);
	return query.available;
}

export function observeDelivery(pi: Bus, received: (delivery: Delivery) => void, muted: (kind: Producer) => void) {
	pi.events.on(RECEIVED, (delivery) => received(delivery as Delivery));
	pi.events.on(MUTED, (kind) => muted(kind as Producer));
}

export function suppressCompletionWhen(pi: Bus, quiet: () => boolean) {
	pi.events.on(QUIET, (request) => {
		if (quiet()) (request as { quiet: boolean }).quiet = true;
	});
}

export function completionSuppressed(pi: Bus): boolean {
	const request = { quiet: false };
	pi.events.emit(QUIET, request);
	return request.quiet;
}
