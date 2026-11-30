"use strict";

const LEFTOVER_KEY = /^\d{10,}$/;

function isLeftover(key, value) {
	return LEFTOVER_KEY.test(key) && Boolean(value) && typeof value === "object" && "file" in value;
}

function withoutLeftovers(media) {
	if (!media || typeof media !== "object" || Array.isArray(media)) return media;
	const kept = {};
	for (const [key, value] of Object.entries(media)) if (!isLeftover(key, value)) kept[key] = value;
	return kept;
}

function leftoverKeys(media) {
	if (!media || typeof media !== "object" || Array.isArray(media)) return [];
	return Object.entries(media)
		.filter(([key, value]) => isLeftover(key, value))
		.map(([key]) => key);
}

module.exports = { withoutLeftovers, leftoverKeys };
