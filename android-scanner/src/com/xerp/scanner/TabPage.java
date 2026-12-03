package com.xerp.scanner;

import android.view.View;

public interface TabPage {
    View getView();
    boolean needsCamera();
    void onShown();
    void onDataUpdated();
    default boolean hasPendingWrite() { return false; }
    default void onCompanySwitched() { onDataUpdated(); }
    void onBarcodeScanned(String code);
    void onCameraStateChanged(boolean open);
}
