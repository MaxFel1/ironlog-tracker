/* Gemeinsamer Garmin-Übungskatalog für FIT-Export, Connect-JSON, Activity-Sync
   und die Live-Übungsauswahl in IRON.LOG. Abhängigkeitsfrei (Browser & Node). */
(function (root) {
  'use strict';

  // Jeder Eintrag verknüpft den IRON.LOG-Anzeigenamen + Aliase mit den
  // FIT-Codes [exercise_category, exercise_name] und Garmin-Connect-Keys.
  const ENTRIES = [
    // Brust / Push
    { name: 'Bankdrücken Langhantel', aliases: ['bankdrücken', 'bench press', 'barbell bench press'], group: 'Brust', fit: [0, 1], connect: ['BENCH_PRESS', 'BARBELL_BENCH_PRESS'] },
    { name: 'Schrägbankdrücken Langhantel', aliases: ['schrägbankdrücken lh', 'incline bench press'], group: 'Brust', fit: [0, 8], connect: ['BENCH_PRESS', 'INCLINE_BARBELL_BENCH_PRESS'] },
    { name: 'Kurzhantel Schrägbank', aliases: ['schrägbank kh', 'schrägbankdrücken kurzhantel', 'incline dumbbell bench press'], group: 'Brust', fit: [0, 9], connect: ['BENCH_PRESS', 'INCLINE_DUMBBELL_BENCH_PRESS'] },
    { name: 'Bankdrücken Kurzhantel', aliases: ['kh bankdrücken', 'dumbbell bench press'], group: 'Brust', fit: [0, 6], connect: ['BENCH_PRESS', 'DUMBBELL_BENCH_PRESS'] },
    { name: 'Brust-Maschine', aliases: ['brustpresse', 'chest press', 'chest press machine', 'brustpresse maschine', 'brustmaschine', 'bankdrücken maschine', 'incline chest press', 'multipresse bankdrücken'], group: 'Brust', fit: [0, 22], connect: ['BENCH_PRESS', 'SMITH_MACHINE_BENCH_PRESS'] },
    { name: 'Liegestütze', aliases: ['push-ups', 'push ups', 'pushups'], group: 'Brust', fit: [22, 77], connect: ['PUSH_UP', 'PUSH_UP'] },
    { name: 'Dips', aliases: ['barren dips', 'trizeps dips', 'dip machine', 'dip maschine'], group: 'Brust', fit: [30, 2], connect: ['TRICEPS_EXTENSION', 'BODY_WEIGHT_DIP'] },
    { name: 'Fliegende Kabelzug', aliases: ['cable fly', 'butterfly', 'butterfly maschine', 'pec deck', 'pectoral', 'pectoral machine', 'chest fly', 'chest fly machine', 'pec fly'], group: 'Brust', fit: [9, 0], connect: ['FLYE', 'CABLE_CROSSOVER'] },

    // Rücken / Pull
    { name: 'Klimmzüge', aliases: ['pull-ups', 'pull ups', 'klimmzug eng', 'klimmzüge breit'], group: 'Rücken', fit: [21, 38], connect: ['PULL_UP', 'PULL_UP'] },
    { name: 'Klimmzüge (oder Latzug breit)', aliases: ['klimmzüge breit oder latzug'], group: 'Rücken', fit: [21, 26], connect: ['PULL_UP', 'WIDE_GRIP_PULL_UP'] },
    { name: 'Latzug breit', aliases: ['latzug', 'latziehen', 'lat ziehen', 'latziehmaschine', 'latzug maschine', 'lat machine', 'lat-machine', 'lat pulldown', 'lat pulldown machine', 'pulldown', 'pulldown machine', 'wide grip lat pulldown', 'vertical traction'], group: 'Rücken', fit: [21, 25], connect: ['PULL_UP', 'WIDE_GRIP_LAT_PULLDOWN'] },
    { name: 'Lat-Pulldown eng (V-Griff)', aliases: ['latzug eng', 'lat machine eng', 'lat pulldown eng', 'close grip lat pulldown'], group: 'Rücken', fit: [21, 5], connect: ['PULL_UP', 'CLOSE_GRIP_LAT_PULLDOWN'] },
    { name: 'Rudern T-Bar oder LH', aliases: ['t-bar rudern', 't-bar row', 'langhantelrudern'], group: 'Rücken', fit: [23, 28], connect: ['ROW', 'T_BAR_ROW'] },
    { name: 'Langhantelrudern (Pendlay)', aliases: ['pendlay row', 'pendlay rudern'], group: 'Rücken', fit: [23, 45], connect: ['ROW', 'BARBELL_ROW'] },
    { name: 'Kabelrudern eng', aliases: ['rudern kabelzug', 'seated cable row', 'rudern sitzend', 'low row', 'low row machine', 'row machine', 'rudermaschine', 'rudern maschine', 'seated row', 'seated row machine', 'upper back', 'upper back machine'], group: 'Rücken', fit: [23, 18], connect: ['ROW', 'SEATED_CABLE_ROW'] },
    { name: 'Kurzhantelrudern', aliases: ['kh rudern', 'chest-supported row', 'dumbbell row'], group: 'Rücken', fit: [23, 13], connect: ['ROW', 'ONE_ARM_BENT_OVER_ROW'] },
    { name: 'Face Pulls', aliases: ['face pull', 'reverse pec deck', 'rear delt', 'rear delt machine', 'reverse fly', 'reverse butterfly'], group: 'Rücken', fit: [23, 5], connect: ['ROW', 'FACE_PULL'] },

    // Schultern
    { name: 'Schulterdrücken Kurzhantel', aliases: ['kh schulterdrücken', 'overhead dumbbell press'], group: 'Schultern', fit: [24, 15], connect: ['SHOULDER_PRESS', 'OVERHEAD_DUMBBELL_PRESS'] },
    { name: 'Schulterdrücken Langhantel', aliases: ['military press', 'overhead press', 'ohp'], group: 'Schultern', fit: [24, 14], connect: ['SHOULDER_PRESS', 'OVERHEAD_BARBELL_PRESS'] },
    { name: 'Schulterdrücken Maschine', aliases: ['shoulder press', 'shoulder press machine', 'schulterpresse', 'schulterpresse maschine', 'overhead press machine', 'delts machine'], group: 'Schultern', fit: [24, 24], connect: ['SHOULDER_PRESS', 'DUMBBELL_SHOULDER_PRESS'] },
    { name: 'Seitheben Kurzhantel', aliases: ['seitheben', 'seitheben maschine', 'lateral raise', 'lateral raise machine', 'dumbbell lateral raise'], group: 'Schultern', fit: [14, 34], connect: ['LATERAL_RAISE', 'DUMBBELL_LATERAL_RAISE'] },
    { name: 'Seitheben Kabel', aliases: ['cable lateral raise'], group: 'Schultern', fit: [14, 4], connect: ['LATERAL_RAISE', 'CABLE_DIAGONAL_RAISE'] },

    // Arme
    { name: 'Bizeps Curl LH', aliases: ['langhantel curl', 'barbell curl', 'sz curl', 'preacher curl', 'scott curl'], group: 'Arme', fit: [7, 3], connect: ['CURL', 'BARBELL_BICEPS_CURL'] },
    { name: 'KH Curl', aliases: ['bizeps curl kurzhantel', 'dumbbell curl', 'konzentrationscurl', 'arm curl', 'arm curl machine', 'biceps curl machine', 'bizeps maschine', 'bizepsmaschine'], group: 'Arme', fit: [7, 46], connect: ['CURL', 'DUMBBELL_BICEPS_CURL'] },
    { name: 'Hammer Curl', aliases: ['hammercurls', 'hammer curls'], group: 'Arme', fit: [7, 16], connect: ['CURL', 'DUMBBELL_HAMMER_CURL'] },
    { name: 'Trizeps Pushdown', aliases: ['pushdown', 'trizepsdrücken', 'trizepsdrücken kabel', 'triceps pressdown', 'arm extension', 'arm extension machine', 'triceps extension', 'triceps extension machine', 'trizeps maschine', 'trizepsmaschine'], group: 'Arme', fit: [30, 39], connect: ['TRICEPS_EXTENSION', 'TRICEPS_PRESSDOWN'] },
    { name: 'French Press', aliases: ['skullcrusher', 'skull crushers', 'stirndrücken'], group: 'Arme', fit: [30, 8], connect: ['TRICEPS_EXTENSION', 'EZ_BAR_OVERHEAD_TRICEPS_EXTENSION'] },

    // Beine & Gesäß
    { name: 'Kniebeugen Langhantel', aliases: ['kniebeuge', 'kniebeugen', 'barbell squat'], group: 'Beine', fit: [28, 6], connect: ['SQUAT', 'BARBELL_BACK_SQUAT'] },
    { name: 'Back Squat', aliases: ['barbell back squat'], group: 'Beine', fit: [28, 6], connect: ['SQUAT', 'BARBELL_BACK_SQUAT'] },
    { name: 'Front Squat', aliases: ['frontkniebeuge', 'barbell front squat'], group: 'Beine', fit: [28, 8], connect: ['SQUAT', 'BARBELL_FRONT_SQUAT'] },
    { name: 'Beinpresse', aliases: ['leg press', 'leg press machine', 'beinpresse maschine', 'horizontal leg press'], group: 'Beine', fit: [28, 0], connect: ['SQUAT', 'LEG_PRESS'] },
    { name: 'Hack Squat', aliases: ['hackenschmidt'], group: 'Beine', fit: [28, 9], connect: ['SQUAT', 'BARBELL_HACK_SQUAT'] },
    { name: 'Bulgarian Split Squat', aliases: ['split squat', 'bulgarian split squats'], group: 'Beine', fit: [17, 18], connect: ['LUNGE', 'DUMBBELL_BULGARIAN_SPLIT_SQUAT'] },
    { name: 'Walking Lunge', aliases: ['ausfallschritte', 'walking lunges', 'walking lunges mit kurzhanteln', 'sandbag lunges', 'kh lunges'], group: 'Beine', fit: [17, 78], connect: ['LUNGE', 'WALKING_LUNGE'] },
    { name: 'Kreuzheben konventionell', aliases: ['kreuzheben', 'deadlift', 'barbell deadlift'], group: 'Beine', fit: [8, 0], connect: ['DEADLIFT', 'BARBELL_DEADLIFT'] },
    { name: 'Trap-Bar Deadlift', aliases: ['hex bar deadlift', 'trap bar kreuzheben'], group: 'Beine', fit: [8, 17], connect: ['DEADLIFT', 'TRAP_BAR_DEADLIFT'] },
    { name: 'Rumänisches Kreuzheben', aliases: ['rdl', 'kh romanian dl', 'kh rdl', 'romanian deadlift'], group: 'Beine', fit: [8, 23], connect: ['DEADLIFT', 'ROMANIAN_DEADLIFT'] },
    { name: 'Hip Thrust Langhantel', aliases: ['hip thrust', 'glute bridge', 'glute machine', 'glute', 'abductor', 'adductor', 'hip abductor', 'hip adductor', 'abduktoren', 'adduktoren'], group: 'Beine', fit: [10, 1], connect: ['HIP_RAISE', 'BARBELL_HIP_THRUST_WITH_BENCH'] },
    { name: 'Beinbeuger liegend', aliases: ['beinbeuger', 'beinbeuger sitzend', 'beinbeuger maschine', 'leg curl', 'leg curl machine', 'seated leg curl', 'lying leg curl', 'hamstring curl', 'hamstring curl machine'], group: 'Beine', fit: [15, 0], connect: ['LEG_CURL', 'LEG_CURL'] },
    { name: 'Beinstrecker', aliases: ['leg extension', 'leg extensions', 'leg extension machine', 'beinstrecker maschine', 'sissy squat'], group: 'Beine', fit: [6, 33], connect: ['CRUNCH', 'LEG_EXTENSIONS'] },
    { name: 'Wadenheben stehend', aliases: ['wadenheben', 'standing calf raise', 'donkey calf raise', 'wadenheben beinpresse', 'calf machine', 'calf raise machine', 'wadenmaschine', 'wadenheben maschine'], group: 'Beine', fit: [1, 18], connect: ['CALF_RAISE', 'STANDING_CALF_RAISE'] },
    { name: 'Wadenheben sitzend', aliases: ['seated calf raise'], group: 'Beine', fit: [1, 6], connect: ['CALF_RAISE', 'SEATED_CALF_RAISE'] },

    // Core & Functional
    { name: 'Plank', aliases: ['unterarmstütz', 'side plank'], group: 'Core', fit: [19, 43], connect: ['PLANK', 'PLANK'], defaultType: 'bodyweight', defaultMetrics: ['time_s'], defaultReps: '60s' },
    { name: 'Hängendes Beinheben', aliases: ['hanging leg raise', 'beinheben'], group: 'Core', fit: [16, 1], connect: ['LEG_RAISE', 'HANGING_LEG_RAISE'] },
    { name: 'Cable Crunch', aliases: ['crunches kabelzug', 'crunch', 'crunch machine', 'crunch maschine', 'bauchpresse', 'bauchpresse maschine', 'bauchmaschine', 'bauch maschine', 'total abdominal', 'total abdominal machine', 'abdominal', 'abdominal machine', 'abdominal crunch', 'abdominal crunch machine', 'ab crunch', 'ab crunch machine', 'rotary torso'], group: 'Core', fit: [6, 1], connect: ['CRUNCH', 'CABLE_CRUNCH'] },
    { name: 'Burpees', aliases: ['burpee', 'burpee broad jump'], group: 'Ganzkörper', fit: [29, 0], connect: ['TOTAL_BODY', 'BURPEE'] },
    { name: 'Kettlebell Swings', aliases: ['kettlebell swing', 'kh swing'], group: 'Ganzkörper', fit: [12, 0], connect: ['HIP_SWING', 'SINGLE_ARM_KETTLEBELL_SWING'] },
    { name: 'Wall Balls', aliases: ['wall ball', 'thruster'], group: 'Ganzkörper', fit: [28, 83], connect: ['SQUAT', 'WALL_BALL'] }
  ];

  const CATEGORY_FALLBACK = {
    0: 'Bankdrücken', 1: 'Wadenheben', 2: 'Kardio', 5: 'Core', 6: 'Crunch',
    7: 'Bizeps Curl', 8: 'Kreuzheben', 9: 'Fliegende', 10: 'Hüftstreckung',
    12: 'Kettlebell Swing', 14: 'Seitheben', 15: 'Beinbeuger', 16: 'Beinheben',
    17: 'Ausfallschritt', 19: 'Plank', 21: 'Klimmzüge', 22: 'Liegestütze',
    23: 'Rudern', 24: 'Schulterdrücken', 28: 'Kniebeuge', 29: 'Ganzkörper', 30: 'Trizeps'
  };

  const CONNECT_CATEGORY_FALLBACK = {
    BENCH_PRESS: 'Bankdrücken', CALF_RAISE: 'Wadenheben', CARDIO: 'Kardio',
    CORE: 'Core', CRUNCH: 'Crunch', CURL: 'Bizeps Curl', DEADLIFT: 'Kreuzheben',
    FLYE: 'Fliegende', HIP_RAISE: 'Hip Thrust', HIP_SWING: 'Kettlebell Swing',
    LATERAL_RAISE: 'Seitheben', LEG_CURL: 'Beinbeuger', LEG_RAISE: 'Beinheben',
    LUNGE: 'Ausfallschritt', PLANK: 'Plank', PULL_UP: 'Klimmzüge',
    PUSH_UP: 'Liegestütze', ROW: 'Rudern', SHOULDER_PRESS: 'Schulterdrücken',
    SQUAT: 'Kniebeuge', TOTAL_BODY: 'Ganzkörper', TRICEPS_EXTENSION: 'Trizeps'
  };

  function normalize(name) {
    return String(name || '').trim().toLocaleLowerCase('de');
  }

  function normalizeLoose(name) {
    return normalize(name)
      .replace(/[()[\]–—/.,:+_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  const BY_NAME = new Map();
  const BY_LOOSE = new Map();
  const BY_FIT = new Map();
  const BY_CONNECT = new Map();
  const ALL_PATTERNS = [];

  for (const entry of ENTRIES) {
    const names = [entry.name, ...(entry.aliases || [])];
    for (const raw of names) {
      const k = normalize(raw);
      if (!BY_NAME.has(k)) BY_NAME.set(k, entry);
      const kl = normalizeLoose(raw);
      if (kl && !BY_LOOSE.has(kl)) BY_LOOSE.set(kl, entry);
      if (kl && kl.length >= 4) ALL_PATTERNS.push({ key: kl, entry });
    }
    const fitKey = `${entry.fit[0]}:${entry.fit[1]}`;
    if (!BY_FIT.has(fitKey)) BY_FIT.set(fitKey, entry);
    const connectKey = `${entry.connect[0]}:${entry.connect[1]}`;
    if (!BY_CONNECT.has(connectKey)) BY_CONNECT.set(connectKey, entry);
  }
  // Längste Schlüssel zuerst, damit "incline bench press" vor "bench press" gewinnt
  ALL_PATTERNS.sort((a, b) => b.key.length - a.key.length);

  // Zweistufiger Keyword-Fallback für freie Geräte-/Übungsnamen (nur im Fallback-Modus)
  const KEYWORD_RULES = [
    { re: /(?:lat\s*pulldown|latzug|lat\s*zieh|lat\s*machine|pulldown|vertical\s*traction)/i, connect: ['PULL_UP', 'WIDE_GRIP_LAT_PULLDOWN'] },
    { re: /(?:klimmzug|klimmzüge|pull\s*up|chin\s*up)/i, connect: ['PULL_UP', 'PULL_UP'] },
    { re: /(?:abdominal|ab\s*crunch|bauch|crunch|sit\s*up|torso|\bcore\b)/i, connect: ['CRUNCH', 'CABLE_CRUNCH'] },
    { re: /(?:beinheb|leg\s*raise|knee\s*raise)/i, connect: ['LEG_RAISE', 'HANGING_LEG_RAISE'] },
    { re: /(?:plank|unterarmstütz)/i, connect: ['PLANK', 'PLANK'] },
    { re: /(?:leg\s*press|beinpress)/i, connect: ['SQUAT', 'LEG_PRESS'] },
    { re: /(?:leg\s*ext|beinstreck)/i, connect: ['CRUNCH', 'LEG_EXTENSIONS'] },
    { re: /(?:leg\s*curl|beinbeug|hamstring)/i, connect: ['LEG_CURL', 'LEG_CURL'] },
    { re: /(?:squat|kniebeug)/i, connect: ['SQUAT', 'BARBELL_BACK_SQUAT'] },
    { re: /(?:deadlift|kreuzheb|\brdl\b|rückenstreck|hyperext|back\s*ext)/i, connect: ['DEADLIFT', 'ROMANIAN_DEADLIFT'] },
    { re: /(?:calf|wade)/i, connect: ['CALF_RAISE', 'STANDING_CALF_RAISE'] },
    { re: /(?:lunge|ausfallschritt)/i, connect: ['LUNGE', 'WALKING_LUNGE'] },
    { re: /(?:glute|hip\s*thrust|hip\s*abduct|hip\s*adduct|abdukt|addukt|gesäß)/i, connect: ['HIP_RAISE', 'BARBELL_HIP_THRUST_WITH_BENCH'] },
    { re: /(?:rear\s*delt|reverse\s*fly|reverse\s*butterfly|face\s*pull)/i, connect: ['ROW', 'FACE_PULL'] },
    { re: /(?:row|ruder|upper\s*back)/i, connect: ['ROW', 'SEATED_CABLE_ROW'] },
    { re: /(?:fly|butterfly|pec\s*deck|pectoral|fliegende)/i, connect: ['FLYE', 'CABLE_CROSSOVER'] },
    { re: /(?:chest\s*press|brustpress|brustdrück|brust\s*masch|bench\s*press|bankdrück)/i, connect: ['BENCH_PRESS', 'SMITH_MACHINE_BENCH_PRESS'] },
    { re: /(?:push\s*up|liegestütz)/i, connect: ['PUSH_UP', 'PUSH_UP'] },
    { re: /(?:lateral\s*raise|seitheb)/i, connect: ['LATERAL_RAISE', 'DUMBBELL_LATERAL_RAISE'] },
    { re: /(?:shoulder|schulter|overhead\s*press|military\s*press|delt)/i, connect: ['SHOULDER_PRESS', 'DUMBBELL_SHOULDER_PRESS'] },
    { re: /\bdip/i, connect: ['TRICEPS_EXTENSION', 'BODY_WEIGHT_DIP'] },
    { re: /(?:tricep|trizeps|pushdown|arm\s*extension|french\s*press|skull\s*crusher)/i, connect: ['TRICEPS_EXTENSION', 'TRICEPS_PRESSDOWN'] },
    { re: /(?:bicep|bizeps|curl)/i, connect: ['CURL', 'DUMBBELL_BICEPS_CURL'] }
  ];

  function findByName(name) {
    return BY_NAME.get(normalize(name)) || BY_LOOSE.get(normalizeLoose(name)) || null;
  }

  function findByNameFuzzy(name) {
    const exact = findByName(name);
    if (exact) return exact;
    const loose = normalizeLoose(name);
    if (!loose) return null;
    for (const p of ALL_PATTERNS) {
      if (loose.includes(p.key)) return p.entry;
    }
    for (const rule of KEYWORD_RULES) {
      if (rule.re.test(loose)) {
        return findByConnect(rule.connect[0], rule.connect[1]) || { name, connect: rule.connect };
      }
    }
    return null;
  }

  function findByFit(category, code) {
    return BY_FIT.get(`${category}:${code}`) || null;
  }

  function findByConnect(category, exerciseName) {
    const cat = String(category || '').toUpperCase();
    const ex = String(exerciseName || '').toUpperCase();
    return BY_CONNECT.get(`${cat}:${ex}`) || null;
  }

  function displayNameForConnect(category, exerciseName) {
    const hit = findByConnect(category, exerciseName);
    if (hit) return hit.name;
    const cat = String(category || '').toUpperCase();
    if (exerciseName) {
      return String(exerciseName).toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    }
    return CONNECT_CATEGORY_FALLBACK[cat] || 'Garmin Übung';
  }

  function listAll() {
    return ENTRIES.map(e => ({ ...e }));
  }

  root.GarminCatalog = {
    ENTRIES,
    CATEGORY_FALLBACK,
    CONNECT_CATEGORY_FALLBACK,
    normalize,
    findByName,
    findByNameFuzzy,
    findByFit,
    findByConnect,
    displayNameForConnect,
    listAll
  };
})(typeof window !== 'undefined' ? window : globalThis);
