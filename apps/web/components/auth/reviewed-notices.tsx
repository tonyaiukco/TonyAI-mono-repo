"use client";

import { useLocale, useTranslations } from "use-intl";
import type { Locale, PublishedNoticeDTO } from "@/lib/types";

export function noticeKey(n: PublishedNoticeDTO, locale: Locale) {
  return [n.kind, n.version, locale].join("/");
}

export function ReviewedNotices({ notices, checked, onCheck }: {
  notices: PublishedNoticeDTO[]; checked: string[]; onCheck: (keys: string[]) => void;
}) {
  const locale = useLocale() as Locale;
  const t = useTranslations("auth.notices");
  return notices.map(n => {
    const key = noticeKey(n, locale);
    return <section key={key} className="space-y-3" aria-labelledby={n.kind}>
      <h2 id={n.kind} className="font-medium">{t(n.purpose)}</h2>
      <p className="text-sm text-muted-foreground">{t("edition", { version: n.version, date: n.publishedAt.slice(0, 10) })}</p>
      <div tabIndex={0} className="max-h-72 overflow-auto whitespace-pre-wrap rounded-md border p-3 text-sm">{n.text[locale]}</div>
      <label className="flex items-start gap-2 text-sm">
        <input type="checkbox" checked={checked.includes(key)} onChange={event =>
          onCheck(event.target.checked ? [...checked, key] : checked.filter(k => k !== key))} />
        {t(n.purpose === "consent" ? "agree" : "acknowledge")}
      </label>
    </section>;
  });
}
