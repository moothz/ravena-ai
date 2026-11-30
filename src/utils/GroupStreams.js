const STREAM_PLATFORMS = ["twitch", "kick", "youtube", "tiktok"];
const MAX_CHANNEL_LENGTH = 100;

const PLATFORM_LABELS = { twitch: "Twitch", kick: "Kick", youtube: "YouTube", tiktok: "TikTok" };

function validateGroupStreams(changes) {
	for (const platform of STREAM_PLATFORMS) {
		if (changes[platform] === undefined) continue;
		if (changes[platform] === null) {
			changes[platform] = [];
			continue;
		}
		const list = changes[platform];
		if (!Array.isArray(list)) {
			return {
				valid: false,
				error: `A lista de canais do ${PLATFORM_LABELS[platform]} é inválida.`
			};
		}
		const seen = new Set();
		for (const entry of list) {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
				return { valid: false, error: `Um canal do ${PLATFORM_LABELS[platform]} é inválido.` };
			}
			const channel = typeof entry.channel === "string" ? entry.channel.trim() : "";
			if (!channel || channel.length > MAX_CHANNEL_LENGTH || /\s/.test(channel)) {
				return {
					valid: false,
					error: `Um canal do ${PLATFORM_LABELS[platform]} está sem nome ou com nome inválido.`
				};
			}
			const key = channel.toLowerCase();
			if (seen.has(key)) {
				return {
					valid: false,
					error: `O canal ${channel} aparece duas vezes no ${PLATFORM_LABELS[platform]}.`
				};
			}
			seen.add(key);
			entry.channel = channel;
		}
	}
	return { valid: true };
}

function addedStreamChannels(before, after) {
	const added = [];
	for (const platform of STREAM_PLATFORMS) {
		if (!Array.isArray(after?.[platform])) continue;
		const known = new Set(
			(Array.isArray(before?.[platform]) ? before[platform] : [])
				.map((c) => String(c?.channel || "").toLowerCase())
				.filter(Boolean)
		);
		for (const entry of after[platform]) {
			const channel = String(entry?.channel || "");
			if (!channel || known.has(channel.toLowerCase())) continue;
			if (entry.pausedUntil && new Date(entry.pausedUntil) > new Date()) continue;
			added.push({ platform, channel });
		}
	}
	return added;
}

module.exports = { STREAM_PLATFORMS, validateGroupStreams, addedStreamChannels };
