package com.xerp.mobile;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;
import java.util.List;

/** Temporary URI grants expose camera JPEGs (capture) and read-only preview PDFs. */
public class AttachmentProvider extends ContentProvider {
    @Override public boolean onCreate() { return true; }
    private boolean isPreviewUri(Uri uri) {
        List<String> segs = uri == null ? null : uri.getPathSegments();
        return segs != null && segs.size() == 2 && "preview".equals(segs.get(0));
    }
    private File file(Uri uri) throws FileNotFoundException {
        List<String> segs = uri == null ? null : uri.getPathSegments();
        if (segs != null && segs.size() == 2 && "preview".equals(segs.get(0))) {
            String name = segs.get(1);
            if (name == null || !name.matches("pdf-[A-Za-z0-9_-]+\\.pdf")) throw new FileNotFoundException("bad preview file");
            File f = new File(new File(getContext().getCacheDir(), "document-preview"), name);
            if (!f.isFile()) throw new FileNotFoundException(name);
            return f;
        }
        String name = uri == null ? null : uri.getLastPathSegment();
        if (segs == null || segs.size() != 1 || name == null || !name.matches("capture-[A-Za-z0-9-]+\\.jpg")) throw new FileNotFoundException("bad camera file");
        File f = new File(new File(getContext().getCacheDir(), "document-camera"), name);
        if (!f.isFile()) throw new FileNotFoundException(name);
        return f;
    }
    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File f = file(uri);
        if (isPreviewUri(uri)) {
            if (!"r".equals(mode)) throw new FileNotFoundException("preview is read-only");
            return ParcelFileDescriptor.open(f, ParcelFileDescriptor.MODE_READ_ONLY);
        }
        if (!"r".equals(mode) && !"w".equals(mode) && !"rw".equals(mode) && !"rwt".equals(mode)) throw new FileNotFoundException("bad mode");
        return ParcelFileDescriptor.open(f, ParcelFileDescriptor.parseMode(mode));
    }
    @Override public String getType(Uri uri) { return isPreviewUri(uri) ? "application/pdf" : "image/jpeg"; }
    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String order) {
        try {
            File f = file(uri);
            String displayName = f.getName();
            if (isPreviewUri(uri)) {
                String qName = uri.getQueryParameter("name");
                if (qName != null) {
                    qName = qName.replaceAll("[\\\\/:*?\"<>|\\r\\n]+", " ").trim();
                    if (!qName.isEmpty()) displayName = qName;
                }
            }
            String[] cols = projection == null ? new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE} : projection;
            MatrixCursor c = new MatrixCursor(cols);
            Object[] row = new Object[cols.length];
            for (int n = 0; n < cols.length; n++) row[n] = OpenableColumns.DISPLAY_NAME.equals(cols[n]) ? displayName : OpenableColumns.SIZE.equals(cols[n]) ? f.length() : null;
            c.addRow(row); return c;
        } catch (FileNotFoundException e) { return null; }
    }
    @Override public Uri insert(Uri u,ContentValues v) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri u,String s,String[] a) { return 0; }
    @Override public int update(Uri u,ContentValues v,String s,String[] a) { return 0; }
}
