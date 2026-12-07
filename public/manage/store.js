import { clone, same } from "./kit.js";

const listeners = new Set();

export const store = {
	original: null,
	draft: null,
	session: null,
	commands: [],
	folders: [],
	members: []
};

export function load(group) {
	store.original = clone(group);
	store.draft = clone(group);
	notify();
}

export function read(path, from = store.draft) {
	return path.split(".").reduce((obj, key) => (obj == null ? undefined : obj[key]), from);
}

export function write(path, value) {
	const keys = path.split(".");
	let obj = store.draft;
	for (const key of keys.slice(0, -1)) {
		if (obj[key] == null || typeof obj[key] !== "object") obj[key] = {};
		obj = obj[key];
	}
	const last = keys[keys.length - 1];
	if (value === undefined) delete obj[last];
	else obj[last] = value;
	notify();
}

export const isChanged = (path) => !same(read(path), read(path, store.original));

export function changes() {
	const out = {};
	const keys = new Set([...Object.keys(store.draft || {}), ...Object.keys(store.original || {})]);
	for (const key of keys) {
		if (!same(store.draft[key], store.original[key])) out[key] = store.draft[key];
	}
	return out;
}

export function commit() {
	store.original = clone(store.draft);
	notify();
}

export function discard() {
	store.draft = clone(store.original);
	notify();
}

export function subscribe(fn) {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

function notify() {
	for (const fn of listeners) fn();
}
