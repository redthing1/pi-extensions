import type { ForegroundWaitOutcome } from "@earendil-works/pi-coding-agent";

export type WaitNoticeOutcome = Exclude<ForegroundWaitOutcome, "ready" | "aborted">;

export const waitNotices = {
	released: { label: "Wait released", text: "The user chose to continue without waiting." },
	timeout: { label: "Wait limit reached", text: "Wait limit reached." },
	skipped: { label: "Wait skipped", text: "Wait skipped. No further waiting is available in this run." },
	steering: { label: "Wait ended for incoming input", text: "Wait ended to receive the incoming message." },
} satisfies Record<WaitNoticeOutcome, { label: string; text: string }>;
