// Service worker do Hub: só existe para o app ser instalável.
// Não guarda nada em cache: as páginas dependem de sessão e dados atuais.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});
