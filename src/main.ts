import {enableProdMode, provideZoneChangeDetection} from '@angular/core';
import {platformBrowserDynamic} from '@angular/platform-browser-dynamic';
import {arch as tauriArch, type as tauriOsType} from '@tauri-apps/plugin-os';

import {AppModule} from './app/app.module';
import {AppConfig} from './environments/environment';
import ReleaseInfo from './release.json';
import {browserTracingIntegration, defaultStackParser, init as initSentry} from "@sentry/angular";

/**
 * Labels the Windows build variant the same way the release source-map bundles
 * are keyed (`windows-x64`, `windows-x86`). The Windows release ships x64 and
 * x86 sets under one Sentry release; the workflow uploads each bundle with
 * `sentry-cli sourcemaps upload --dist <variant>` and events carry this `dist`,
 * keeping the two sets' mappings from cross-resolving. Other platforms upload
 * the single default bundle without a dist tag (the original behaviour), so
 * their events leave `dist` unset. Outside a Tauri window the OS internals are
 * absent and Sentry initialises with no dist.
 */
function resolveSentryDist(): string | undefined {
    try {
        const osType = tauriOsType();
        if (osType !== 'windows') {
            return undefined;
        }
        const archNames: Record<string, string> = {
            x86_64: 'x64', amd64: 'x64',
            x86: 'x86', i686: 'x86', i586: 'x86',
            aarch64: 'arm64', arm64: 'arm64',
            arm: 'arm',
        };
        return `windows-${archNames[tauriArch()] ?? tauriArch()}`;
    } catch {
        return undefined;
    }
}

initSentry({
    dsn: "https://93c623f5a47940f0b7bac7d0d5f6a91f@o4504977150377984.ingest.sentry.io/4504978685689856",
    dist: resolveSentryDist(),
    tracePropagationTargets: [],
    integrations: [
        browserTracingIntegration()
    ],
    enabled: !!ReleaseInfo.version,
    environment: AppConfig.environment,
    release: ReleaseInfo.version || 'local',
    stackParser: (stack: string, skipFirst?: number) => {
        // noinspection HttpUrlsUsage
        stack = stack.replace(/@tauri:\/\//g, "@http://");
        return defaultStackParser(stack, skipFirst);
    },
    beforeBreadcrumb: (breadcrumb) => {
        return breadcrumb.level !== 'debug' ? breadcrumb : null;
    },
    beforeSendTransaction: () => {
        return null;
    },
    beforeSend: (event, hint) => {
        const originalException: any = hint.originalException;
        if (originalException && originalException['reason']) {
            if (originalException['unhandled'] !== true) {
                return null;
            }
        }
        return event;
    },
    // Set tracesSampleRate to 1.0 to capture 100%
    // of transactions for performance monitoring.
    // We recommend adjusting this value in production
    tracesSampleRate: 1.0,
});

if (AppConfig.production) {
    enableProdMode();
}

platformBrowserDynamic()
    .bootstrapModule(AppModule, { applicationProviders: [provideZoneChangeDetection()], preserveWhitespaces: false,})
    .catch(err => console.error(err));

const darkTheme = window.matchMedia('(prefers-color-scheme: dark)');

document.documentElement.setAttribute('data-bs-theme', darkTheme.matches ? 'dark' : 'light');
if (darkTheme.addEventListener) {
    darkTheme.addEventListener('change', (media) => {
        document.documentElement.setAttribute('data-bs-theme', media.matches ? 'dark' : 'light');
    });
} else {
    // noinspection JSDeprecatedSymbols
    darkTheme.addListener?.((ev) => document.documentElement.setAttribute(
        'data-bs-theme', ev.matches ? 'dark' : 'light'));
}
