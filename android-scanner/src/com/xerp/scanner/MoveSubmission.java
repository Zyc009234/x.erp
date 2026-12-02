package com.xerp.scanner;

/** One immutable request per cart. Old-account callbacks cannot finish a new-account submission. */
public final class MoveSubmission {
    public static final class Ticket {
        public final String url, token, payload, idempotencyKey;
        private Ticket(String url, String token, String payload, String key) {
            this.url = url; this.token = token; this.payload = payload; this.idempotencyKey = key;
        }
    }
    private Ticket pending;
    private Ticket lastRequest;
    public synchronized boolean isPending() { return pending != null; }
    public synchronized Ticket begin(String url, String token, String payload) {
        if (pending != null) return null;
        String key = lastRequest != null && lastRequest.url.equals(url) && lastRequest.token.equals(token) && lastRequest.payload.equals(payload)
                ? lastRequest.idempotencyKey : java.util.UUID.randomUUID().toString();
        pending = new Ticket(url, token, payload, key);
        lastRequest = pending;
        return pending;
    }
    public synchronized boolean finish(Ticket ticket) {
        if (ticket == null || pending != ticket) return false;
        pending = null;
        return true;
    }
    public synchronized boolean succeeded(Ticket ticket) {
        if (!finish(ticket)) return false;
        lastRequest = null;
        return true;
    }
    public synchronized void invalidate() { pending = null; lastRequest = null; }
}
