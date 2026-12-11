package com.essentialvocab.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.view.KeyEvent;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.core.content.pm.PackageInfoCompat;
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout;

import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends AppCompatActivity {

    private static final String TARGET_URL = "file:///android_asset/index.html";
    private static final String OTA_VERSION_URL = "https://jaxongir11-it.github.io/essential-english-vocab/version.json";
    private static final String OTA_BUNDLE_FALLBACK_URL = "https://jaxongir11-it.github.io/essential-english-vocab/index.html";
    private static final long AUTO_UPDATE_INTERVAL_MS = 10 * 60 * 1000L;

    private static final int FILE_CHOOSER_REQUEST_CODE = 1001;
    private static final int PERMISSION_REQUEST_CODE = 2001;

    private WebView webView;
    private SwipeRefreshLayout swipeRefresh;
    private ValueCallback<Uri[]> fileUploadCallback;
    private String cameraPhotoPath;

    private final AtomicBoolean updateCheckInFlight = new AtomicBoolean(false);
    private volatile long lastUpdateCheckMs = 0L;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        cleanupStaleOtaIfApkNewer();
        checkRequiredPermissions();

        FrameLayout rootLayout = new FrameLayout(this);
        swipeRefresh = new SwipeRefreshLayout(this);
        webView = new WebView(this);

        swipeRefresh.addView(webView);
        rootLayout.addView(swipeRefresh);
        setContentView(rootLayout);

        // WebSettings configuration (same file:// origin kept at all times to preserve user accounts & localStorage)
        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setAllowFileAccessFromFileURLs(true);
        settings.setAllowUniversalAccessFromFileURLs(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        settings.setUserAgentString(settings.getUserAgentString() + " EssentialVocabApp/" + getInstalledVersionName());

        webView.addJavascriptInterface(new NativeOcrBridge(), "AndroidNativeOCR");
        webView.addJavascriptInterface(new AppUpdaterBridge(), "AndroidAppUpdater");

        swipeRefresh.setOnRefreshListener(() -> webView.reload());

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri uri = request != null ? request.getUrl() : null;
                if (uri != null && "file".equals(uri.getScheme()) && "/android_asset/index.html".equals(uri.getPath())) {
                    File otaHtml = getValidOtaHtmlFile();
                    if (otaHtml != null) {
                        try {
                            Map<String, String> headers = new HashMap<>();
                            headers.put("Cache-Control", "no-store, no-cache, must-revalidate");
                            return new WebResourceResponse(
                                    "text/html",
                                    "UTF-8",
                                    200,
                                    "OK",
                                    headers,
                                    new BufferedInputStream(new FileInputStream(otaHtml))
                            );
                        } catch (Exception ignored) {}
                    }
                }
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                super.onPageStarted(view, url, favicon);
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                swipeRefresh.setRefreshing(false);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                super.onReceivedError(view, request, error);
                swipeRefresh.setRefreshing(false);
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(() -> {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                        request.grant(request.getResources());
                    }
                });
            }

            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> filePathCallback, FileChooserParams fileChooserParams) {
                if (fileUploadCallback != null) {
                    fileUploadCallback.onReceiveValue(null);
                }
                fileUploadCallback = filePathCallback;

                Intent takePictureIntent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
                File photoFile = null;
                try {
                    photoFile = createImageFile();
                    takePictureIntent.putExtra("PhotoPath", cameraPhotoPath);
                } catch (IOException ex) {
                    // Error occurred while creating the File
                }

                if (photoFile != null) {
                    Uri photoURI = FileProvider.getUriForFile(MainActivity.this,
                            getApplicationContext().getPackageName() + ".provider",
                            photoFile);
                    takePictureIntent.putExtra(MediaStore.EXTRA_OUTPUT, photoURI);
                    takePictureIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                }

                boolean wantsCapture = (fileChooserParams != null && fileChooserParams.isCaptureEnabled());
                if (wantsCapture && photoFile != null && takePictureIntent.resolveActivity(getPackageManager()) != null) {
                    try {
                        startActivityForResult(takePictureIntent, FILE_CHOOSER_REQUEST_CODE);
                        return true;
                    } catch (Exception ignored) {}
                }

                Intent contentSelectionIntent = new Intent(Intent.ACTION_GET_CONTENT);
                contentSelectionIntent.addCategory(Intent.CATEGORY_OPENABLE);
                contentSelectionIntent.setType("image/*");

                Intent[] intentArray = (photoFile != null) ? new Intent[]{takePictureIntent} : new Intent[0];

                Intent chooserIntent = new Intent(Intent.ACTION_CHOOSER);
                chooserIntent.putExtra(Intent.EXTRA_INTENT, contentSelectionIntent);
                chooserIntent.putExtra(Intent.EXTRA_TITLE, "Lug'at daftari yoki kitob rasmini tanlang");
                chooserIntent.putExtra(Intent.EXTRA_INITIAL_INTENTS, intentArray);

                startActivityForResult(chooserIntent, FILE_CHOOSER_REQUEST_CODE);
                return true;
            }
        });

        webView.loadUrl(TARGET_URL);
        checkAndApplyOtaUpdate(false);
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (System.currentTimeMillis() - lastUpdateCheckMs >= AUTO_UPDATE_INTERVAL_MS) {
            checkAndApplyOtaUpdate(false);
        }
    }

    private long getInstalledApkVersionCode() {
        try {
            PackageInfo pInfo = getPackageManager().getPackageInfo(getPackageName(), 0);
            return PackageInfoCompat.getLongVersionCode(pInfo);
        } catch (Exception ignored) {
            return 1L;
        }
    }

    private String getInstalledVersionName() {
        try {
            PackageInfo pInfo = getPackageManager().getPackageInfo(getPackageName(), 0);
            return pInfo.versionName != null ? pInfo.versionName : "1.0.9";
        } catch (Exception ignored) {
            return "1.0.9";
        }
    }

    private File getOtaDir() {
        File dir = new File(getFilesDir(), "ota");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    private JSONObject readOtaMeta() {
        File metaFile = new File(getOtaDir(), "meta.json");
        if (!metaFile.exists()) return null;
        try {
            String raw = readTextFile(metaFile);
            return new JSONObject(raw);
        } catch (Exception ignored) {
            return null;
        }
    }

    private long getActiveOtaVersionCode() {
        JSONObject meta = readOtaMeta();
        return meta != null ? meta.optLong("versionCode", 0L) : 0L;
    }

    private String getActiveOtaVersionName() {
        JSONObject meta = readOtaMeta();
        return meta != null ? meta.optString("version", getInstalledVersionName()) : getInstalledVersionName();
    }

    private long getEffectiveVersionCode() {
        File otaHtml = getValidOtaHtmlFile();
        long installed = getInstalledApkVersionCode();
        if (otaHtml != null) {
            return Math.max(installed, getActiveOtaVersionCode());
        }
        return installed;
    }

    private void cleanupStaleOtaIfApkNewer() {
        try {
            long installed = getInstalledApkVersionCode();
            long otaCode = getActiveOtaVersionCode();
            if (otaCode > 0 && otaCode <= installed) {
                File otaHtml = new File(getOtaDir(), "index.html");
                File otaMeta = new File(getOtaDir(), "meta.json");
                if (otaHtml.exists()) otaHtml.delete();
                if (otaMeta.exists()) otaMeta.delete();
            }
        } catch (Exception ignored) {}
    }

    private File getValidOtaHtmlFile() {
        File otaHtml = new File(getOtaDir(), "index.html");
        if (!otaHtml.exists() || otaHtml.length() < 350000) return null;
        if (getActiveOtaVersionCode() <= getInstalledApkVersionCode()) return null;
        return otaHtml;
    }

    private boolean isAllowedHttpsUrl(String urlStr) {
        if (urlStr == null) return false;
        try {
            Uri uri = Uri.parse(urlStr.trim());
            if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
            String host = uri.getHost() != null ? uri.getHost().toLowerCase(Locale.US) : "";
            return host.equals("jaxongir11-it.github.io")
                    || host.equals("essential-english-vocab.vercel.app")
                    || host.equals("github.com")
                    || host.endsWith(".githubusercontent.com");
        } catch (Exception ignored) {
            return false;
        }
    }

    private String fetchUrlString(String urlStr, int timeoutMs) throws IOException {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setUseCaches(false);
            conn.setRequestProperty("Cache-Control", "no-cache");
            if (conn.getResponseCode() < 200 || conn.getResponseCode() >= 300) {
                throw new IOException("HTTP " + conn.getResponseCode());
            }
            try (InputStream in = new BufferedInputStream(conn.getInputStream());
                 ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                }
                return new String(out.toByteArray(), StandardCharsets.UTF_8);
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void downloadUrlToFile(String urlStr, File destFile, int timeoutMs) throws IOException {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setInstanceFollowRedirects(true);
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setUseCaches(false);
            if (conn.getResponseCode() < 200 || conn.getResponseCode() >= 300) {
                throw new IOException("HTTP " + conn.getResponseCode());
            }
            try (InputStream in = new BufferedInputStream(conn.getInputStream());
                 FileOutputStream out = new FileOutputStream(destFile)) {
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) != -1) {
                    out.write(buf, 0, n);
                }
                out.flush();
            }
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private String readTextFile(File file) throws IOException {
        try (FileInputStream in = new FileInputStream(file);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) != -1) {
                out.write(buf, 0, n);
            }
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private void writeTextFile(File file, String content) throws IOException {
        try (FileOutputStream out = new FileOutputStream(file)) {
            out.write(content.getBytes(StandardCharsets.UTF_8));
            out.flush();
        }
    }

    private void checkAndApplyOtaUpdate(final boolean manualTrigger) {
        if (!updateCheckInFlight.compareAndSet(false, true)) return;
        lastUpdateCheckMs = System.currentTimeMillis();

        new Thread(() -> {
            try {
                String jsonRaw = fetchUrlString(OTA_VERSION_URL + "?t=" + System.currentTimeMillis(), 10000);
                JSONObject info = new JSONObject(jsonRaw);
                long remoteCode = info.optLong("versionCode", 0L);
                String remoteVersion = info.optString("version", "");
                String bundleUrl = info.optString("bundleUrl", OTA_BUNDLE_FALLBACK_URL);
                String apkUrl = info.optString("apkUrl", "");
                long minNativeCode = info.optLong("minNativeVersionCode", 0L);
                String notes = info.optString("notes", "");

                long effectiveCode = getEffectiveVersionCode();
                if (remoteCode <= effectiveCode) {
                    if (manualTrigger) {
                        dispatchUpdateStatus("up_to_date", getActiveOtaVersionName(), effectiveCode, minNativeCode, apkUrl, "");
                    }
                    return;
                }

                // Always allow OTA HTML update if URL is trusted HTTPS
                if (isAllowedHttpsUrl(bundleUrl)) {
                    File otaDir = getOtaDir();
                    File tmpHtml = new File(otaDir, "index.html.tmp");
                    downloadUrlToFile(bundleUrl + "?t=" + System.currentTimeMillis(), tmpHtml, 25000);

                    if (tmpHtml.length() > 350000) {
                        String htmlStr = readTextFile(tmpHtml);
                        boolean looksValid = (htmlStr.contains("<!DOCTYPE html>") || htmlStr.contains("<!doctype html>"))
                                && htmlStr.contains("bootApp")
                                && htmlStr.contains("</html>");
                        if (looksValid) {
                            File finalHtml = new File(otaDir, "index.html");
                            File tmpMeta = new File(otaDir, "meta.json.tmp");
                            File finalMeta = new File(otaDir, "meta.json");

                            JSONObject meta = new JSONObject();
                            meta.put("version", remoteVersion);
                            meta.put("versionCode", remoteCode);
                            meta.put("notes", notes);
                            meta.put("updatedAt", System.currentTimeMillis());
                            writeTextFile(tmpMeta, meta.toString());

                            if (finalHtml.exists()) finalHtml.delete();
                            if (finalMeta.exists()) finalMeta.delete();
                            boolean movedHtml = tmpHtml.renameTo(finalHtml);
                            boolean movedMeta = tmpMeta.renameTo(finalMeta);

                            if (movedHtml && movedMeta) {
                                String statusType = (minNativeCode > getInstalledApkVersionCode()) ? "ready_with_apk" : "ready";
                                dispatchUpdateStatus(statusType, remoteVersion, remoteCode, minNativeCode, apkUrl, notes);
                                return;
                            }
                        }
                    }
                    if (tmpHtml.exists()) tmpHtml.delete();
                }

                if (minNativeCode > getInstalledApkVersionCode() && isAllowedHttpsUrl(apkUrl)) {
                    dispatchUpdateStatus("apk_available", remoteVersion, remoteCode, minNativeCode, apkUrl, notes);
                } else if (manualTrigger) {
                    dispatchUpdateStatus("error", remoteVersion, remoteCode, minNativeCode, apkUrl, "Yuklab olishda xatolik yuz berdi");
                }
            } catch (Exception e) {
                if (manualTrigger) {
                    dispatchUpdateStatus("error", getActiveOtaVersionName(), getEffectiveVersionCode(), 0L, "", e.getMessage());
                }
            } finally {
                updateCheckInFlight.set(false);
            }
        }).start();
    }

    private void dispatchUpdateStatus(String status, String version, long versionCode, long minNativeCode, String apkUrl, String notes) {
        try {
            JSONObject payload = new JSONObject();
            payload.put("status", status);
            payload.put("version", version != null ? version : "");
            payload.put("versionCode", versionCode);
            payload.put("installedApkVersionCode", getInstalledApkVersionCode());
            payload.put("minNativeVersionCode", minNativeCode);
            payload.put("apkUrl", apkUrl != null ? apkUrl : "");
            payload.put("notes", notes != null ? notes : "");
            final String jsCall = "if(window.__onAppUpdateStatus){window.__onAppUpdateStatus(" + payload.toString() + ");}";
            if (webView != null) {
                webView.post(() -> webView.evaluateJavascript(jsCall, null));
            }
        } catch (Exception ignored) {}
    }

    private class AppUpdaterBridge {
        @JavascriptInterface
        public String getVersionInfo() {
            try {
                JSONObject info = new JSONObject();
                File validOta = getValidOtaHtmlFile();
                info.put("versionName", validOta != null ? getActiveOtaVersionName() : getInstalledVersionName());
                info.put("versionCode", getEffectiveVersionCode());
                info.put("installedApkVersionCode", getInstalledApkVersionCode());
                info.put("otaActive", validOta != null);
                return info.toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void checkForUpdateNow() {
            checkAndApplyOtaUpdate(true);
        }

        @JavascriptInterface
        public void saveSessionBackup(final String json) {
            if (json == null || json.isEmpty()) return;
            try {
                File backupFile = new File(getCacheDir(), "account_session_checkpoint.json");
                writeTextFile(backupFile, json);
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public String readSessionBackup() {
            try {
                File backupFile = new File(getCacheDir(), "account_session_checkpoint.json");
                if (!backupFile.exists()) return "";
                return readTextFile(backupFile);
            } catch (Exception ignored) {
                return "";
            }
        }

        @JavascriptInterface
        public void clearSessionBackup() {
            try {
                File backupFile = new File(getCacheDir(), "account_session_checkpoint.json");
                if (backupFile.exists()) backupFile.delete();
            } catch (Exception ignored) {}
        }

        @JavascriptInterface
        public void openOrDownloadApk(final String apkUrl) {
            if (!isAllowedHttpsUrl(apkUrl)) return;
            new Thread(() -> {
                try {
                    File updDir = new File(getFilesDir(), "updates");
                    if (!updDir.exists()) updDir.mkdirs();
                    File apkFile = new File(updDir, "EssentialEnglishVocab-update.apk");
                    File tmpApk = new File(updDir, "EssentialEnglishVocab-update.apk.tmp");
                    downloadUrlToFile(apkUrl, tmpApk, 60000);
                    if (tmpApk.length() > 1000000) {
                        if (apkFile.exists()) apkFile.delete();
                        tmpApk.renameTo(apkFile);
                        runOnUiThread(() -> launchApkInstaller(apkFile, apkUrl));
                    } else {
                        runOnUiThread(() -> openExternalUrl(apkUrl));
                    }
                } catch (Exception e) {
                    runOnUiThread(() -> openExternalUrl(apkUrl));
                }
            }).start();
        }
    }

    private void openExternalUrl(String url) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            startActivity(i);
        } catch (Exception ignored) {}
    }

    private void launchApkInstaller(File apkFile, String fallbackUrl) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {
                Intent permIntent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName()));
                startActivity(permIntent);
            }
            Uri apkUri = FileProvider.getUriForFile(this,
                    getApplicationContext().getPackageName() + ".provider",
                    apkFile);
            Intent installIntent = new Intent(Intent.ACTION_VIEW);
            installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(installIntent);
        } catch (Exception e) {
            openExternalUrl(fallbackUrl);
        }
    }

    private File createImageFile() throws IOException {
        String timeStamp = new SimpleDateFormat("yyyyMMdd_HHmmss", Locale.getDefault()).format(new Date());
        String imageFileName = "JPEG_" + timeStamp + "_";
        File storageDir = getExternalFilesDir(Environment.DIRECTORY_PICTURES);
        File image = File.createTempFile(imageFileName, ".jpg", storageDir);
        cameraPhotoPath = "file:" + image.getAbsolutePath();
        return image;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQUEST_CODE) {
            if (fileUploadCallback == null) {
                super.onActivityResult(requestCode, resultCode, data);
                return;
            }
            Uri[] results = null;

            if (resultCode == Activity.RESULT_OK) {
                if (data == null || data.getData() == null) {
                    if (cameraPhotoPath != null) {
                        results = new Uri[]{Uri.parse(cameraPhotoPath)};
                    }
                } else {
                    String dataString = data.getDataString();
                    if (dataString != null) {
                        results = new Uri[]{Uri.parse(dataString)};
                    }
                }
            }

            fileUploadCallback.onReceiveValue(results);
            fileUploadCallback = null;
        } else {
            super.onActivityResult(requestCode, resultCode, data);
        }
    }

    private void checkRequiredPermissions() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this,
                    new String[]{Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO},
                    PERMISSION_REQUEST_CODE);
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && webView.canGoBack()) {
            webView.goBack();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    private class NativeOcrBridge {
        @JavascriptInterface
        public void recognizeImage(final String callbackId, final String dataUrl) {
            new Thread(() -> {
                try {
                    String base64Part = dataUrl;
                    if (base64Part != null && base64Part.contains(",")) {
                        base64Part = base64Part.substring(base64Part.indexOf(",") + 1);
                    }
                    if (base64Part == null || base64Part.isEmpty()) {
                        dispatchOcrCallback(callbackId, false, "", null, "Empty image");
                        return;
                    }
                    byte[] decoded = Base64.decode(base64Part, Base64.DEFAULT);
                    Bitmap bitmap = BitmapFactory.decodeByteArray(decoded, 0, decoded.length);
                    if (bitmap == null) {
                        dispatchOcrCallback(callbackId, false, "", null, "Bitmap decode failed");
                        return;
                    }
                    InputImage image = InputImage.fromBitmap(bitmap, 0);
                    TextRecognizer recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
                    recognizer.process(image)
                            .addOnSuccessListener(visionText -> {
                                try {
                                    JSONArray linesArr = new JSONArray();
                                    for (Text.TextBlock block : visionText.getTextBlocks()) {
                                        for (Text.Line line : block.getLines()) {
                                            JSONObject obj = new JSONObject();
                                            obj.put("text", line.getText());
                                            android.graphics.Rect box = line.getBoundingBox();
                                            if (box != null) {
                                                obj.put("left", box.left);
                                                obj.put("top", box.top);
                                                obj.put("right", box.right);
                                                obj.put("bottom", box.bottom);
                                            }
                                            linesArr.put(obj);
                                        }
                                    }
                                    dispatchOcrCallback(callbackId, true, visionText.getText(), linesArr, null);
                                } catch (Exception ex) {
                                    dispatchOcrCallback(callbackId, true, visionText.getText(), null, null);
                                } finally {
                                    recognizer.close();
                                    if (!bitmap.isRecycled()) bitmap.recycle();
                                }
                            })
                            .addOnFailureListener(e -> {
                                recognizer.close();
                                if (!bitmap.isRecycled()) bitmap.recycle();
                                dispatchOcrCallback(callbackId, false, "", null, e.getMessage());
                            });
                } catch (Exception e) {
                    dispatchOcrCallback(callbackId, false, "", null, e.getMessage());
                }
            }).start();
        }
    }

    private void dispatchOcrCallback(String callbackId, boolean success, String fullText, JSONArray linesArr, String error) {
        try {
            JSONObject payload = new JSONObject();
            payload.put("success", success);
            payload.put("text", fullText != null ? fullText : "");
            if (linesArr != null) {
                payload.put("lines", linesArr);
            }
            if (error != null) {
                payload.put("error", error);
            }
            final String jsCall = "if(window.__onAndroidOcrResult){window.__onAndroidOcrResult("
                    + JSONObject.quote(callbackId) + "," + payload.toString() + ");}";
            webView.post(() -> webView.evaluateJavascript(jsCall, null));
        } catch (Exception ignored) {}
    }
}
