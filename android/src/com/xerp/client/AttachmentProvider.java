package com.xerp.client;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;

/** Temporary URI grants expose only JPEGs created in the dedicated capture directory. */
public class AttachmentProvider extends ContentProvider {
    @Override public boolean onCreate() { return true; }
    private File file(Uri uri) throws FileNotFoundException {
        String name=uri.getLastPathSegment();
        if(uri.getPathSegments().size()!=1 || name==null || !name.matches("capture-[A-Za-z0-9-]+\\.jpg")) throw new FileNotFoundException("bad camera file");
        File f=new File(new File(getContext().getCacheDir(),"document-camera"),name);
        if(!f.isFile()) throw new FileNotFoundException(name);
        return f;
    }
    @Override public ParcelFileDescriptor openFile(Uri uri,String mode) throws FileNotFoundException {
        File f=file(uri);
        if(!"r".equals(mode) && !"w".equals(mode) && !"rw".equals(mode) && !"rwt".equals(mode)) throw new FileNotFoundException("bad mode");
        return ParcelFileDescriptor.open(f,ParcelFileDescriptor.parseMode(mode));
    }
    @Override public String getType(Uri uri) { return "image/jpeg"; }
    @Override public Cursor query(Uri uri,String[] projection,String selection,String[] args,String order) {
        try {
            File f=file(uri);
            String[] cols=projection==null?new String[]{OpenableColumns.DISPLAY_NAME,OpenableColumns.SIZE}:projection;
            MatrixCursor c=new MatrixCursor(cols);
            Object[] row=new Object[cols.length];
            for(int n=0;n<cols.length;n++) row[n]=OpenableColumns.DISPLAY_NAME.equals(cols[n])?f.getName():OpenableColumns.SIZE.equals(cols[n])?f.length():null;
            c.addRow(row);return c;
        } catch(FileNotFoundException e) { return null; }
    }
    @Override public Uri insert(Uri u,ContentValues v) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri u,String s,String[] a) { return 0; }
    @Override public int update(Uri u,ContentValues v,String s,String[] a) { return 0; }
}
