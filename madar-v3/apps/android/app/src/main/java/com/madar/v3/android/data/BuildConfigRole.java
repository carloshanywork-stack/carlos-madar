package com.madar.v3.android.data;

import android.content.Context;

import com.madar.v3.android.BuildConfig;

public final class BuildConfigRole {
    private BuildConfigRole() {}
    public static String role(Context context) {
        return BuildConfig.APP_ROLE + "-" + context.getPackageName();
    }
}
