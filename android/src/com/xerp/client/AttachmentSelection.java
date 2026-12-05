package com.xerp.client;

import java.util.LinkedHashSet;

/** MIME filters shared by camera and Android's multiple-file picker. */
public final class AttachmentSelection {
    public static String[] mimeTypes(String[] accepts) {
        LinkedHashSet<String> out = new LinkedHashSet<>();
        if (accepts != null) for (String entry : accepts) if (entry != null) for (String raw : entry.split(",")) {
            String type=raw.trim().toLowerCase(java.util.Locale.ROOT);
            if (type.equals(".pdf")) type="application/pdf";
            if (type.equals(".jpg") || type.equals(".jpeg")) type="image/jpeg";
            if (type.equals(".png")) type="image/png";
            if (type.equals(".webp")) type="image/webp";
            if (type.matches("[a-z0-9.+-]+/[a-z0-9.+*-]+")) out.add(type);
        }
        return out.toArray(new String[0]);
    }
    public static boolean imagesOnly(String[] accepts) {
        String[] types=mimeTypes(accepts);
        if(types.length==0) return false;
        for(String type:types) if(!type.startsWith("image/")) return false;
        return true;
    }
    private AttachmentSelection() {}
}
