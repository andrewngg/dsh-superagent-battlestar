package com.superbutler.reporter;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * 极简 HTTP 客户端（仅用平台 API，无第三方依赖）：
 * 向 BattleStar Hub 注册设备、上报位置、查看待处理命令。
 * 网络错误不抛出，而是返回 status=-1 的 Result，由调用方统一处理。
 */
public final class HubApi {

    /** 一次 HTTP 结果。status=-1 表示网络/超时错误。 */
    public static final class Result {
        public final int status;
        public final String body;

        Result(int status, String body) {
            this.status = status;
            this.body = body == null ? "" : body;
        }

        public boolean ok() { return status >= 200 && status < 300; }

        public JSONObject json() {
            try {
                return new JSONObject(body);
            } catch (Exception e) {
                return null;
            }
        }

        public String error() {
            if (status == -1) return "网络错误：" + body;
            JSONObject j = json();
            if (j != null) {
                JSONObject err = j.optJSONObject("error");
                if (err != null) return err.optString("message", "");
            }
            return "";
        }
    }

    private HubApi() {
    }

    /** 单次请求，返回 status+body（同一连接内读取，不重复发请求）。 */
    private static Result http(String method, String url, String jsonBody, String... headerPairs) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            conn.setRequestMethod(method);
            conn.setRequestProperty("Accept", "application/json");
            // 命令接口是「取走即删」，任何一层缓存都会让命令丢失/重复
            conn.setUseCaches(false);
            if (jsonBody != null) {
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type", "application/json");
            }
            for (int i = 0; i + 1 < headerPairs.length; i += 2) {
                conn.setRequestProperty(headerPairs[i], headerPairs[i + 1]);
            }
            if (jsonBody != null) {
                byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(bytes);
                }
            }
            int status = conn.getResponseCode();
            InputStream is = (status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream();
            StringBuilder sb = new StringBuilder();
            if (is != null) {
                try (BufferedReader reader = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
                    String line;
                    while ((line = reader.readLine()) != null) {
                        sb.append(line);
                    }
                }
            }
            return new Result(status, sb.toString());
        } catch (IOException e) {
            return new Result(-1, e.getMessage() == null ? "unknown" : e.getMessage());
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** 注册/更新设备（加入码方式）。成功 body 含 deviceId / deviceToken / joinCode。 */
    public static Result register(String hub, String joinCode, String deviceName, String agentVersion) {
        JSONObject manifest;
        try {
            manifest = new JSONObject();
            manifest.put("name", deviceName == null || deviceName.isEmpty() ? "爸妈的手机" : deviceName);
            manifest.put("platform", "android");
            manifest.put("kind", "custom");
            manifest.put("agentVersion", agentVersion == null ? "0.1.0" : agentVersion);
            JSONArray tags = new JSONArray();
            tags.put("location-reporter");
            manifest.put("tags", tags);
        } catch (Exception e) {
            return new Result(-1, "构造请求失败：" + e.getMessage());
        }
        return http("POST", hub + "/api/devices/register", manifest.toString(),
                "x-butler-join-code", joinCode == null ? "" : joinCode);
    }

    /** 上报位置。payload 至少含 lat/lng；可含 accuracy/battery/wifi/at。 */
    public static Result postLocation(String hub, String deviceId, String deviceToken, JSONObject payload) {
        String body = (payload == null) ? "{}" : payload.toString();
        return http("POST", hub + "/api/devices/" + enc(deviceId) + "/location", body,
                "x-butler-device-token", deviceToken == null ? "" : deviceToken);
    }

    /** 一次性取走待处理命令（waitMs=0，不阻塞）。注意：Hub 侧 GET /commands 是「取出即删除」，不是窥探。 */
    public static JSONArray takeCommands(String hub, String deviceId, String deviceToken) {
        Result res = http("GET", hub + "/api/devices/" + enc(deviceId) + "/commands?waitMs=0&limit=5",
                null, "x-butler-device-token", deviceToken == null ? "" : deviceToken);
        if (!res.ok()) return new JSONArray();
        JSONObject json = res.json();
        JSONArray cmds = json != null ? json.optJSONArray("commands") : null;
        return cmds != null ? cmds : new JSONArray();
    }

    private static String enc(String s) {
        try {
            return URLEncoder.encode(s == null ? "" : s, "UTF-8");
        } catch (Exception e) {
            return s == null ? "" : s;
        }
    }
}
