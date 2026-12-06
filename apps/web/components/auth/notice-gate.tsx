"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { LanguageSwitcher } from "@/components/i18n/language-switcher";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { useErrorToast } from "@/lib/i18n/hooks";
import { useSignOut } from "@/lib/use-sign-out";
import type { AuthUser, Locale, PublishedNoticeDTO } from "@/lib/types";
import { noticeKey, ReviewedNotices } from "./reviewed-notices";

export function NoticeGate({ notices, refresh }: { notices: PublishedNoticeDTO[]; refresh: (user: AuthUser) => void }) {
  const [checked, setChecked] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const locale = useLocale() as Locale;
  const t = useTranslations();
  const showError = useErrorToast();
  const signOut = useSignOut();
  const ready = notices.every(n => checked.includes(noticeKey(n, locale)));
  async function accept() {
    if (!ready || saving) return;
    setSaving(true);
    try {
      for (const n of notices) {
        await api.acceptNotice({ kind: n.kind, version: n.version, language: locale, accepted: true });
      }
    } catch (error) {
      showError(error);
    } finally {
      try { refresh(await api.me()); } catch (error) { showError(error); }
      setSaving(false);
    }
  }
  return <main className="mx-auto max-w-2xl space-y-6 p-6">
    <LanguageSwitcher collapsed={false} />
    <ReviewedNotices notices={notices} checked={checked} onCheck={setChecked} />
    <div className="flex gap-3">
      <Button disabled={!ready || saving} onClick={() => void accept()}>{t("auth.notices.continue")}</Button>
      <Button variant="outline" onClick={() => void signOut()}>{t("common.signOut")}</Button>
    </div>
  </main>;
}
