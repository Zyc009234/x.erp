package com.xerp.scanner;

/** One immutable request per cart. Old-account callbacks cannot finish a new-account submission. */
public final class MoveSubmission {
    public static final class Ticket {
        public final String url, token, payload;
        private Ticket(String url, String token, String payload) {
            this.url = url; this.token = token; this.payload = payload;
        }
    }
    private Ticket pending;
    public synchronized boolean isPending() { return pending != null; }
    public synchronized Ticket begin(String url, String token, String payload) {
        if (pending != null) return null;
        pending = new Ticket(url, token, payload);
        return pending;
    }
    public synchronized boolean finish(Ticket ticket) {
        if (ticket == null || pending != ticket) return false;
        pending = null;
        return true;
    }
    public synchronized void invalidate() { pending = null; }
}
