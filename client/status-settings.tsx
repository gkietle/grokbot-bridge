import { useRpc, useSettings, useSubscription } from "@getpaseo/plugin/client";
import { Loading, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { urlProblem } from "../shared/settings";
import { deliveryText, type JobView, resendRpc, statusSecretRpc, statusSettings, watchLabel, watchSubscription } from "../shared/watch";

const title = "Job status webhook";

// The job status webhook and the jobs it reports, below the messages settings. The signing secret
// stays on the daemon host: this screen only asks for it to be made, exported or replaced there.
export function StatusSettings() {
  const settings = useSettings(statusSettings);
  if (settings.status === "loading") return <Loading />;
  if (settings.status !== "ready")
    return (
      <SettingsSection title={title}>
        <SettingsCard>
          <SettingsRow label="Job status webhook settings" error={settings.error} />
        </SettingsCard>
      </SettingsSection>
    );
  // Remounts with the saved URL after each save, from this app or another.
  return (
    <StatusForm
      key={settings.revision}
      saved={settings.values.url}
      saving={settings.saving}
      saveError={settings.saveError}
      save={(url) => settings.save({ url }, settings.revision)}
    />
  );
}

type FormProps = { saved: string; saving: boolean; saveError: string | null; save(url: string): Promise<boolean> };

function StatusForm({ saved, saving, saveError, save }: FormProps) {
  const [url, setUrl] = useState(saved);
  const askSecret = useRpc(statusSecretRpc);
  const resend = useRpc(resendRpc);
  const [secret, setSecret] = useState<{ exists?: boolean; note: string | null; error: string | null }>({ note: null, error: null });
  const [busy, setBusy] = useState(false);
  const [jobs, setJobs] = useState<JobView[]>([]);
  // Why a Resend failed to reach the daemon, until the next update of the jobs.
  const [failed, setFailed] = useState<Record<string, string>>({});
  useSubscription(watchSubscription, {}, (event) => {
    setJobs(event.jobs);
    setFailed({});
  });

  const secretAction = (action: "status" | "export" | "replace") => {
    setBusy(true);
    return askSecret({ action })
      .then(
        (result) => setSecret({ exists: result.exists, note: result.message ?? null, error: result.error ?? null }),
        () => setSecret((current) => ({ ...current, error: "The daemon did not answer." })),
      )
      .finally(() => setBusy(false));
  };
  useEffect(() => void secretAction("status"), []);

  const next = url.trim();
  const urlError = next ? urlProblem(next) : null;
  return (
    <SettingsSection title={title}>
      <SettingsCard>
        <SettingsInput
          disabled={saving}
          label="Status webhook URL"
          hint="The POST URL of the routine that receives job status reports; apart from the messages webhook above. Empty: no reports are sent."
          initialValue={saved}
          placeholder="https://…"
          error={urlError}
          onChangeText={setUrl}
        />
        <SettingsAction
          label="Save URL"
          hint="Applies to the next report."
          error={saveError}
          actionLabel={saving ? "Saving…" : "Save"}
          disabled={saving || next === saved || !!urlError}
          onPress={() => void save(next)}
        />
        <SettingsAction
          label="Signing secret"
          hint={
            secret.note ??
            `${secret.exists ? "Each report is signed with it in X-Paseo-Signature." : "None yet."} Export ${secret.exists ? "writes it" : "makes one and writes it"} to a file on the daemon host, for you to register with the receiver. No app ever sees it.`
          }
          error={secret.error}
          actionLabel={busy ? "Working…" : "Export"}
          disabled={busy}
          onPress={() => void secretAction("export")}
        />
        <SettingsAction
          label="Replace signing secret"
          hint="Makes a new secret and exports it. The receiver refuses reports until you register the new one."
          actionLabel="Replace"
          disabled={busy}
          onPress={() => void secretAction("replace")}
        />
      </SettingsCard>
      <SettingsCard>
        <SettingsRow
          label="Watched jobs"
          hint={`${jobs.length === 0 ? "None yet." : `${jobs.length} watched.`} A dispatcher has a job watched by creating its Lead with the label ${watchLabel}=<job id>. Resend posts a job's last report again, with the same X-Webhook-ID.`}
        />
        {jobs.map((job) => (
            <SettingsAction
              key={job.jobId}
              label={`${job.jobId} · ${job.title ?? job.leadId}`}
              hint={deliveryText(job)}
              error={failed[job.jobId] ?? null}
              actionLabel="Resend"
              disabled={!job.eventId || job.delivery?.state === "pending"}
              onPress={() =>
                void resend({ jobId: job.jobId }).then(
                  (result) => !result.ok && setFailed((current) => ({ ...current, [job.jobId]: result.message })),
                  () => setFailed((current) => ({ ...current, [job.jobId]: "Not resent: the daemon did not answer." })),
                )
              }
            />
          ))}
      </SettingsCard>
    </SettingsSection>
  );
}
