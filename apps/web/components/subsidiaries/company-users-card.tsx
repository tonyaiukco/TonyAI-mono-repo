"use client";

import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { Users } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { UserSummaryDTO } from "@/lib/types";
import { everyUser } from "@/lib/every-user";
import { companyAccounts } from "@/lib/users-view";

/**
 * The accounts that hold access to one company (Phase 3, Bug Report v5 item
 * 10; design D9), read from the users list the reader is shown — so a
 * super_admin sees the accounts it administers there and no other. The page
 * renders it only for a reader who may read the users list.
 */
export function CompanyUsersCard({ subsidiaryId }: { subsidiaryId: string }) {
  const t = useTranslations("subsidiaries");
  const tUsers = useTranslations("users");
  const locale = useLocale();
  const [users, setUsers] = useState<UserSummaryDTO[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    setFailed(false);
    everyUser()
      .then((all) => live && setUsers(all))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [subsidiaryId]);

  const accounts = users ? companyAccounts(users, subsidiaryId, locale) : [];
  return (
    <Card data-testid="company-users-card">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Users className="h-4 w-4 text-primary" />
          {t("accounts.title")}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {failed ? (
          <p className="text-sm text-destructive">{t("accounts.failed")}</p>
        ) : users === null ? (
          <p className="text-sm text-muted-foreground">{t("detail.loading")}</p>
        ) : accounts.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("accounts.empty")}</p>
        ) : (
          <ul className="divide-y divide-border">
            {accounts.map((u) => (
              <li key={u.id} className="flex items-center justify-between gap-3 py-2 text-sm" data-testid="company-account">
                <span className="min-w-0">
                  <span className="block truncate font-medium">{u.fullName}</span>
                  <span className="block truncate text-xs text-muted-foreground">{u.email}</span>
                </span>
                <Badge variant="outline">{tUsers(`roles.${u.role}`)}</Badge>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
