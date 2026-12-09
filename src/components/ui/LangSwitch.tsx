import { useI18n, LANGS, type Lang } from '../../i18n';

// Each language named in its own words, so the button is readable to whoever needs it.
const LABEL: Record<Lang, { short: string; name: string }> = {
  en: { short: 'EN', name: 'English' },
  zh: { short: '中', name: '中文' },
  pt: { short: 'PT', name: 'Português (Brasil)' },
};

// Compact EN/中/PT toggle used on the canvas toolbar and the landing page.
export default function LangSwitch() {
  const lang = useI18n((s) => s.lang);
  const setLang = useI18n((s) => s.setLang);

  return (
    <div className="flex items-center bg-card/90 backdrop-blur border border-line rounded-lg shadow-sm overflow-hidden">
      {LANGS.map((l) => (
        <button
          key={l}
          onClick={() => setLang(l)}
          title={LABEL[l].name}
          aria-label={LABEL[l].name}
          aria-pressed={lang === l}
          className={`px-2 h-8 text-2xs font-medium transition-colors ${
            lang === l ? 'bg-accent text-white' : 'text-ink-muted hover:bg-wash'
          }`}
        >
          {LABEL[l].short}
        </button>
      ))}
    </div>
  );
}
