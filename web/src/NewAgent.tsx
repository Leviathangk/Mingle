import { type FormEvent, useCallback, useEffect, useState } from "react";
import type { Navigate } from "./App.tsx";
import { type AgentView, api, type BrainStatus, type ModelList, type SshHost } from "./api.ts";
import { BrainList, SignInBrain, useSignIn } from "./Brains.tsx";
import { useCached } from "./cache.ts";
import { errorText, type Locale, type MessageKey, useI18n } from "./i18n.ts";
import { type Place, RunLocationPicker, SshSetup, useSshHosts } from "./SshLocation.tsx";
import {
  ApiKeyHint,
  Button,
  DiceIcon,
  Field,
  GroupRow,
  HarnessIcon,
  Input,
  PageHeader,
  Problem,
  Select,
  Spinner,
  Step,
  Steps,
  Textarea,
} from "./ui.tsx";

const ROLE_TEMPLATES = ["assistant", "group", "coder", "translator", "tutor", "coach"] as const;

/** Companion-like names the dice button suggests, picked for the console's language. */
const NAME_POOLS: Record<Locale, readonly string[]> = {
  en: [
    "Alex",
    "Sam",
    "Maya",
    "Nina",
    "Theo",
    "Luna",
    "Milo",
    "Zoe",
    "Kai",
    "Ivy",
    "Remy",
    "Nova",
    "Juno",
    "Otto",
    "Wren",
    "Sage",
    "Finn",
    "Isla",
    "Hugo",
    "Cleo",
    "Ada",
    "Ellis",
    "Nico",
    "Rae",
    "Luca",
    "Pia",
    "Arlo",
    "Freya",
    "Jude",
    "Mira",
    "Owen",
    "Skye",
    "Tess",
    "Uma",
    "Vera",
    "Wade",
    "Yuki",
    "Zane",
    "Quinn",
    "Robin",
  ],
  "zh-CN": [
    "小满",
    "阿禾",
    "知微",
    "一诺",
    "安安",
    "栗子",
    "桃桃",
    "米团",
    "晚星",
    "青柠",
    "木木",
    "朵朵",
    "念念",
    "拾光",
    "阿泽",
    "小舟",
    "立夏",
    "谷雨",
    "麦麦",
    "布丁",
    "团子",
    "芝麻",
    "豆豆",
    "阿黎",
    "南风",
    "北北",
    "初一",
    "十五",
    "多多",
    "年年",
    "岁岁",
    "小鱼",
    "溪溪",
    "苔苔",
    "柿子",
    "糯米",
  ],
};

/** A pool name that is not the current value and not another agent's, when the pool can offer one. */
function suggestName(pool: readonly string[], taken: ReadonlySet<string>, current: string): string {
  const fresh = pool.filter((n) => n !== current && !taken.has(n.toLowerCase()));
  const list = fresh.length > 0 ? fresh : pool.filter((n) => n !== current);
  return list[Math.floor(Math.random() * list.length)] ?? "";
}

export function NewAgent({
  first,
  only,
  taken,
  onNavigate,
  onCreated,
}: {
  first: boolean;
  /** The one agent there already is, if exactly one: the note above the form offers it instead. */
  only?: AgentView | undefined;
  /** Names other agents already have: the suggest button avoids them. */
  taken: readonly string[];
  onNavigate: Navigate;
  onCreated: (agent: AgentView) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [place, setPlace] = useState<Place>({ host: null, setup: false });
  const { hosts, remember } = useSshHosts();
  const remote = place.host ?? undefined;
  const remoteHost = hosts.find((host) => host.id === place.host);
  /** A host is being set up: leaving now would drop it halfway, so the location word holds still. */
  const [settingUp, setSettingUp] = useState(false);
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [harness, setHarness] = useState("");
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  function chooseModel(id: string) {
    setModel(id);
    setEffort("");
  }
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // A host being added has no brains yet; every other place reads its own list.
  const {
    value: harnesses,
    error: brainFailure,
    reload: reloadBrains,
  } = useCached<BrainStatus[]>(
    place.host === null && place.setup ? null : `brains:${remote ?? "local"}`,
    () => api.brains(false, remote),
    [],
    () => api.brains(true, remote),
  );
  const brainError = brainFailure ? errorText(t, brainFailure) : null;
  const loadBrains = useCallback(() => void reloadBrains(), [reloadBrains]);
  // The first installed harness is the default choice, as soon as the list is known.
  useEffect(() => {
    if (harnesses) setHarness((current) => current || harnesses.find((b) => b.installed)?.id || "");
  }, [harnesses]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const selected = harnesses?.find((h) => h.id === harness);
    if (!name.trim() || !selected || selected.disabled || busy) return;
    setBusy(true);
    setError(null);
    try {
      const agent = await api.createAgent({
        name: name.trim(),
        role,
        harness,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      });
      // The shell must know the new agent before we route to it, or it treats the slug as gone.
      await onCreated(agent);
      // Straight on to the next step: putting it in a chat app.
      onNavigate({ kind: "connect", slug: agent.slug }, { replace: true });
    } catch (e) {
      setError(errorText(t, e));
      setBusy(false);
    }
  }

  function moveTo(next: Place) {
    // Choosing the same host again (or finishing its setup) asks it for its brains again.
    if (next.host === place.host && !next.setup) void reloadBrains();
    setPlace(next);
    setHarness("");
    chooseModel("");
  }
  const ready = (host: SshHost) => {
    remember(host);
    moveTo({ host: host.id, setup: false });
  };

  const named = name.trim().length > 0;
  const chosen = harnesses?.find((h) => h.id === harness);
  const takenNames = new Set(taken.map((n) => n.toLowerCase()));
  const form = (
    <form onSubmit={submit} className="flex flex-col gap-8">
      {/* One agent is enough for most people (docs/spec.md 1.5): say so before they make a second. */}
      {first ? null : (
        <p className="rounded-card border border-line bg-bg2 px-4 py-3 text-small text-ink2">
          {t("new.oneIsEnough")}
          {only ? (
            <button
              type="button"
              onClick={() => onNavigate({ kind: "connect", slug: only.slug })}
              className="mt-1 block font-medium text-accent hover:underline"
            >
              {t("new.connectInstead", { name: only.name })}
            </button>
          ) : null}
        </p>
      )}
      <Steps>
        <Step n={1} state={named ? "done" : "now"} title={t("new.step1")} open>
          <div className="relative">
            <Input
              autoFocus
              required
              aria-label={t("create.name")}
              className="pr-10"
              value={name}
              maxLength={40}
              placeholder={t("create.namePlaceholder")}
              onChange={(e) => setName(e.target.value)}
            />
            <button
              type="button"
              title={t("create.nameGenerate")}
              aria-label={t("create.nameGenerate")}
              onClick={() => setName((current) => suggestName(NAME_POOLS[locale], takenNames, current.trim()))}
              className="absolute top-1/2 right-1.5 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-small text-ink3 transition-colors duration-[120ms] hover:bg-bg3 hover:text-ink"
            >
              <DiceIcon />
            </button>
          </div>
        </Step>
        <Step n={2} state={named ? "now" : "todo"} open title={t("new.step2")} hint={t("new.step2Hint")}>
          <Textarea
            value={role}
            rows={4}
            aria-label={t("create.role")}
            placeholder={t("create.rolePlaceholder")}
            onChange={(e) => setRole(e.target.value)}
          />
          <div className="flex flex-wrap gap-1.5">
            {ROLE_TEMPLATES.map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => setRole(t(`role.${key}.text` as MessageKey))}
                className="h-7 rounded-full border border-line2 px-3 text-small text-ink2 transition-colors duration-[120ms] hover:border-accent hover:text-accent"
              >
                {t(`role.${key}` as MessageKey)}
              </button>
            ))}
          </div>
        </Step>
        <Step n={3} state={named ? "now" : "todo"} open title={t("new.step3")} hint={t("new.step3Hint")}>
          <RunLocationPicker place={place} hosts={hosts} disabled={busy || settingUp} onChange={moveTo} />
          {place.setup ? (
            <SshSetup
              key={remoteHost?.id ?? "new"}
              host={remoteHost}
              disabled={busy}
              onBusy={setSettingUp}
              onReady={ready}
              onCancel={() =>
                remoteHost
                  ? setPlace({ host: remoteHost.id, setup: false })
                  : hosts[0]
                    ? moveTo({ host: hosts[0].id, setup: false })
                    : moveTo({ host: null, setup: false })
              }
            />
          ) : (
            <>
              {brainError ? (
                <Problem title={brainError}>
                  <div className="flex flex-wrap gap-2">
                    <Button onClick={loadBrains}>{t("ssh.retry")}</Button>
                    {remoteHost ? (
                      <Button onClick={() => setPlace({ host: remoteHost.id, setup: true })}>
                        {t("ssh.reconnect")}
                      </Button>
                    ) : null}
                  </div>
                </Problem>
              ) : null}
              <BrainPicker
                onBrainsChanged={loadBrains}
                harnesses={harnesses}
                harness={harness}
                model={model}
                effort={effort}
                onHarness={(id) => {
                  if (harness === id) return;
                  setHarness(id);
                  chooseModel("");
                }}
                onModel={chooseModel}
                onEffort={setEffort}
              />
            </>
          )}
        </Step>
      </Steps>
      <div className="flex flex-col gap-3 border-t border-line pt-5">
        <p className="text-small text-ink2">{t(place.host || place.setup ? "ssh.notice" : "create.notice")}</p>
        {error ? <p className="text-small text-red">{error}</p> : null}
        <div className="flex items-center gap-2">
          <Button type="submit" variant="primary" disabled={busy || !named || !chosen || Boolean(chosen.disabled)}>
            {busy ? t("new.creating") : t("new.create")}
          </Button>
          <Button variant="ghost" onClick={() => onNavigate({ kind: "home" })}>
            {t("create.cancel")}
          </Button>
        </div>
      </div>
    </form>
  );

  if (first) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <div className="drag h-[52px] shrink-0" />
        <div className="mx-auto flex w-full max-w-[520px] flex-col gap-6 px-6 pb-12">
          <div className="flex flex-col gap-1.5">
            <h1 className="text-title2 font-semibold">{t("new.title")}</h1>
            <p className="text-ink2">{t("new.subtitle")}</p>
          </div>
          {form}
        </div>
      </div>
    );
  }
  return (
    <>
      <PageHeader title={t("new.title")} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex max-w-[560px] flex-col gap-6 px-6 py-6 md:px-8">{form}</div>
      </div>
    </>
  );
}

/**
 * Installed harnesses as choices, and the models the chosen one offers right now. The ones
 * not installed are a click away: each installs with its vendor's own installer.
 */
export function BrainPicker({
  harnesses,
  harness,
  model,
  effort,
  onEffort,
  onHarness,
  onModel,
  onBrainsChanged,
}: {
  harnesses: BrainStatus[] | null;
  harness: string;
  model: string;
  effort: string;
  onEffort: (level: string) => void;
  onHarness: (id: string) => void;
  onModel: (id: string) => void;
  onBrainsChanged: () => void;
}) {
  const { t } = useI18n();
  const [more, setMore] = useState(false);
  const chosen = harnesses?.find((h) => h.id === harness);
  const { state: signIn, reread } = useSignIn(chosen);
  if (harnesses === null) {
    return (
      <p className="flex items-center gap-2 text-small text-ink2">
        <Spinner /> {t("brain.looking")}
      </p>
    );
  }
  const installed = harnesses.filter((h) => h.installed);
  const others = harnesses.filter((h) => !h.installed && !h.unsupported);
  const otherInstalling = others.some((h) => h.installJob?.state === "running");
  const selected = installed.find((h) => h.id === harness);
  return (
    <div className="flex flex-col gap-3">
      {installed.length === 0 ? <Problem title={t("brain.none")}>{t("brain.noneInstall")}</Problem> : null}
      {installed.length > 0 && !installed.some((h) => !h.disabled) ? (
        <Problem title={t("brain.noneCompatible")} />
      ) : null}
      <div role="radiogroup" aria-label={t("create.brain")} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {installed.map((h) => (
          // biome-ignore lint/a11y/useSemanticElements: a styled choice; a native radio cannot take this look
          <button
            key={h.id}
            type="button"
            role="radio"
            aria-checked={h.id === harness}
            disabled={Boolean(h.disabled)}
            title={h.disabled ? errorText(t, { code: h.disabled.code, next: h.disabled.reason }) : undefined}
            onClick={() => onHarness(h.id)}
            className="flex min-w-0 items-center gap-3 rounded-control border border-line2 bg-bg px-3 py-2.5 text-left transition-colors duration-[120ms] enabled:hover:bg-bg2 aria-checked:border-accent aria-checked:bg-accent-tint aria-checked:ring-1 aria-checked:ring-accent disabled:cursor-not-allowed disabled:bg-bg2 disabled:text-ink2"
          >
            <HarnessIcon harness={h} size={28} />
            <span className="flex min-w-0 flex-col">
              <span className="truncate font-medium">{h.name}</span>
              {h.version ? <span className="truncate text-caption text-ink3">{h.version}</span> : null}
              {/* The reason is on hover: a brain nobody picked should not fill the page with text. */}
              {h.disabled ? <span className="truncate text-caption text-ink2">{t("brain.incompatible")}</span> : null}
            </span>
          </button>
        ))}
      </div>
      {others.length ? (
        installed.length === 0 ? (
          <BrainList brains={others} onChanged={onBrainsChanged} />
        ) : more || otherInstalling ? (
          <BrainList brains={others} onChanged={onBrainsChanged} onCollapse={() => setMore(false)} />
        ) : (
          <button
            type="button"
            onClick={() => setMore(true)}
            className="self-start text-small text-accent hover:underline"
          >
            {t("brain.more", { count: String(others.length) })}
          </button>
        )
      ) : null}
      {chosen && signIn?.kind === "signed_out" && chosen.canSignIn ? (
        <Problem title={t("brain.signedOut")}>
          <div className="flex flex-col gap-2 pt-1">
            <span>{t("brain.signInBody", { name: chosen.name })}</span>
            <SignInBrain brain={chosen} onDone={reread} />
          </div>
        </Problem>
      ) : null}
      {selected && !selected.disabled && signIn?.kind !== "signed_out" ? (
        <ModelPicker harness={harness} value={model} onChange={onModel} effort={effort} onEffort={onEffort} />
      ) : null}
    </div>
  );
}

export function ModelPicker({
  harness,
  value,
  onChange,
  effort,
  onEffort,
  disabled = false,
  inline = false,
}: {
  harness: string;
  value: string;
  onChange: (id: string) => void;
  effort: string;
  onEffort: (level: string) => void;
  disabled?: boolean;
  /** In settings, render each control in its own group row. */
  inline?: boolean;
}) {
  const { t } = useI18n();
  const { value: list } = useCached<ModelList>(`models:${harness}`, () => api.models(harness), {
    kind: "unsupported",
  });

  const wrap = (control: React.ReactNode, label: MessageKey = "create.model") =>
    inline ? (
      <GroupRow>
        <span className="min-w-0 flex-1">{t(label)}</span>
        {control}
      </GroupRow>
    ) : (
      <Field label={t(label)} hint={label === "create.model" && !value ? t("brain.defaultHint") : undefined}>
        {control}
      </Field>
    );
  if (list === null) {
    return wrap(
      <span className="flex h-[34px] items-center gap-2 text-small text-ink2">
        <Spinner /> {t("brain.models")}
      </span>,
    );
  }
  if (list.kind === "unauthenticated") {
    return inline ? (
      wrap(<span className="text-small text-amber">{t("brain.signedOut")}</span>)
    ) : (
      <Problem title={t("brain.signedOut")}>
        {t("brain.signedOutBody")}
        <ApiKeyHint harness={harness} />
      </Problem>
    );
  }
  // "default" is Claude Code's own name for "whatever it would pick": that is our first option.
  const all = list.kind === "ok" ? list.models : [];
  const models = all.filter((m) => m.id !== "default");
  const fallback = all.find((m) => m.isDefault);
  const selected = value ? all.find((m) => m.id === value) : (fallback ?? all.find((m) => m.id === "default"));
  const levels = selected?.disabled ? [] : (selected?.effortLevels ?? []);
  const modelField = wrap(
    <Select
      aria-label={t("create.model")}
      className={inline ? "!w-[220px]" : ""}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">{fallback ? t("brain.defaultNamed", { name: fallback.name }) : t("brain.default")}</option>
      {models.map((m) => (
        <option key={m.id} value={m.id} disabled={Boolean(m.disabled)}>
          {m.provider ? `${m.name} · ${m.provider}` : m.name}
        </option>
      ))}
      {value && !models.some((m) => m.id === value) ? <option value={value}>{value}</option> : null}
    </Select>,
  );
  // Keep a saved override removable even when the harness no longer lists it.
  if (!levels.length && !effort) return modelField;
  const label = (level: string) => {
    const key = effortLabels.get(level);
    return key ? t(key) : level;
  };
  return (
    <>
      {modelField}
      {wrap(
        <Select
          aria-label={t("effort.label")}
          className={inline ? "!w-[220px]" : ""}
          value={effort}
          disabled={disabled}
          onChange={(e) => onEffort(e.target.value)}
        >
          <option value="">{t("effort.inherit")}</option>
          {levels.map((level) => (
            <option key={level} value={level}>
              {label(level)}
            </option>
          ))}
          {effort && !levels.includes(effort) ? (
            <option value={effort} disabled>
              {label(effort)}
            </option>
          ) : null}
        </Select>,
        "effort.label",
      )}
    </>
  );
}

// Display unfamiliar levels verbatim. Their native identifiers always go back unchanged.
const effortLabels = new Map<string, MessageKey>([
  ["off", "effort.off"],
  ["none", "effort.none"],
  ["minimal", "effort.minimal"],
  ["low", "effort.low"],
  ["medium", "effort.medium"],
  ["high", "effort.high"],
  ["xhigh", "effort.xhigh"],
  ["max", "effort.max"],
  ["ultra", "effort.ultra"],
  ["persistent", "effort.persistent"],
  ["auto", "effort.auto"],
]);
