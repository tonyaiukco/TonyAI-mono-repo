"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { ImagePlus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { useErrorToast } from "@/lib/i18n/hooks";
import { companyInitials, LOGO_ACCEPT } from "@/lib/company-logo-view";

/**
 * A company's logo (Phase 3, Bug Report v5 item 08): the image through its
 * short-lived signed URL, or the initials of its short name when it has none.
 * A writer sets, replaces and removes it here; the API judges the bytes.
 */
export function CompanyLogo({
  subsidiaryId,
  shortName,
  legalName,
  canManage,
  size = 56,
}: {
  subsidiaryId: string;
  shortName: string | null;
  legalName: string;
  canManage: boolean;
  size?: number;
}) {
  const t = useTranslations("subsidiaries");
  const showError = useErrorToast();
  const input = useRef<HTMLInputElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api
      .getSubsidiaryLogo(subsidiaryId)
      .then((res) => live && setUrl(res.url))
      // A logo that cannot be read is shown as the initials; nothing to act on.
      .catch(() => live && setUrl(null));
    return () => {
      live = false;
    };
  }, [subsidiaryId]);

  async function upload(file: File | undefined) {
    if (!file) return;
    setBusy(true);
    try {
      const res = await api.uploadSubsidiaryLogo(subsidiaryId, file);
      setUrl(res.url);
      toast.success(t("logo.saved"));
    } catch (e) {
      showError(e);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  }

  async function remove() {
    setBusy(true);
    try {
      await api.deleteSubsidiaryLogo(subsidiaryId);
      setUrl(null);
      toast.success(t("logo.removed"));
    } catch (e) {
      showError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex items-center gap-3" data-testid="company-logo">
      {url ? (
        <img
          src={url}
          alt={t("logo.alt", { name: legalName })}
          width={size}
          height={size}
          className="rounded-md border border-border object-contain"
          style={{ width: size, height: size }}
          data-testid="company-logo-image"
        />
      ) : (
        <div
          className="flex items-center justify-center rounded-md border border-border bg-primary/10 font-semibold text-primary"
          style={{ width: size, height: size }}
          aria-label={t("logo.alt", { name: legalName })}
          role="img"
          data-testid="company-logo-initials"
        >
          {companyInitials(shortName, legalName)}
        </div>
      )}
      {canManage && (
        <div className="flex items-center gap-1">
          <input
            ref={input}
            type="file"
            accept={LOGO_ACCEPT}
            className="hidden"
            onChange={(e) => void upload(e.target.files?.[0])}
            data-testid="company-logo-input"
          />
          <Button variant="outline" size="sm" className="gap-1.5" disabled={busy} onClick={() => input.current?.click()}>
            <ImagePlus className="h-3.5 w-3.5" />
            {url ? t("logo.replace") : t("logo.upload")}
          </Button>
          {url && (
            <Button variant="ghost" size="icon" className="h-8 w-8" disabled={busy} onClick={() => void remove()} aria-label={t("logo.remove")}>
              <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
