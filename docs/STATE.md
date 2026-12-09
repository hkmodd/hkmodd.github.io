# STATE — Manifesto operativo

Fonte di verità per turno. Si **legge prima** di agire, si **aggiorna dopo**.
Il contesto della chat è volatile; questo file no.

Ultimo aggiornamento: **2026-12-08**, sessione "portfolio: fluidità solo ingegneria" (ca556a2 e 704d39e pushati; campo neurale in worker committato, non pushato). Garda non toccato.

---

## PROGETTO

| | |
|---|---|
| nome | `hkmodd.github.io` — portfolio + **mini open world parkour** su Garda |
| obiettivo | un videogioco in browser costruito come un tripla A: cura su ogni dettaglio, peso da sito web |
| perimetro | **5.42 × 2.61 km = 14.15 km²** — Punta San Vigilio, Monte Luppia, La Rocca, entro il comune |
| stack | React 19 + Vite 8 · `three/webgpu` 0.185.1 + TSL · Rapier SIMD 0.20 · Blender 5.2.1 + BlenderGIS 2.2.15 |
| deploy | GitHub Pages via Actions su `main` — **push solo su richiesta esplicita** |
| documenti | **`ARENA.md` il piano v2** · `GARDA.md` archivio v1 · `STACK.md` stack · `PROMPT.md` avvio · `LAGO-1-1.md` brief GIS originale |

---

## FATTO — nodi immutabili

- **v1 completa e archiviata** — non si butta: è la riserva di spunti e di trappole pagate.
- **Perimetro v2 misurato** — `tools/garda/perimetro.mjs`: confine comunale OSM, capisaldi, bbox, costo.
- **Georeferenziazione provata** — UTM32 di BlenderGIS contro implementazione indipendente: **scarto 5 mm** (`tools/gis/env.py`, `tools/gis/utm.mjs`).
- **BlenderGIS gira su Blender 5.2.1** — enable headless riuscito, `importgis.*` / `exportgis.*` / `geoscene.*` vivi. Il Webmap è modale, GUI-only: la geoscene si imposta da codice.
- **DTM LiDAR 5 m acquisito e verificato** — 30 tile, copertura arena 8/8 celle, quote confermate sui 7 capisaldi con **scarto massimo 7.3 m** (`tools/gis/fetch-dtm.mjs`, `tools/gis/dtm.mjs`).
- **Sagome degli edifici** — layer 13337 "Edifici del Veneto" per comune: **2181 edifici nell'arena**, agg. feb 2022. Senza quote (`tools/gis/ctrn.mjs`).
- **ALTEZZE RILEVATE** — GeoDBT classe `UN_VOL`: **4859 corpi di fabbrica nell'arena, 100% con gronda e piede**. Mediana 4.9 m. Controllo incrociato piede-vs-LiDAR: **mediana -0.60 m** (`tools/gis/edifici.mjs`).
- **Città in scena** — 4831 corpi estrusi fra le loro due quote rilevate, 176 616 vertici, nessuna altezza inventata (`tools/gis/import_citta.py`).
- **PORTFOLIO — sblocco ridisegnato + frame budget** (2026-10-02). Lock "strumento": lastra di vetro, rotta tratteggiata, nodo di contatto, cornice editoriale, lettura `000→100`. Zero filtri su ciò che cambia, una scrittura DOM per frame, strike solo transform/opacity. Sezioni montate sotto il lucchetto (`staged`), hero/sezioni dietro `startTransition` su stato React (zustand è sync), `Sections` memo. Hero idle + scroll bead su compositor, DataCore plasma senza trig per pixel (0 diff su 567k canali), animazioni infinite in pausa fuori schermo (`src/lib/offscreenAnimations.ts`), React separato da motion (`codeSplitting.groups`), preload solo font latin. Bench: `scripts/perf.mjs`, `scripts/perf-lock.mjs`, `scripts/trace.mjs` su `npm run build && npm run preview`.
- **PORTFOLIO — motore neurale + igiene** (2026-10-02). Upload GPU gated su `NeuralFrame.seq` (nessun re-upload di frame identici a 120/144 Hz), header parsato una volta per frame, canvas GL/WebGPU senza depth buffer (tutto additivo), cresta dell'onda per-vertex (`varying`) come il riferimento GLSL, compute WebGPU in un solo submit. `DprGovernor` con warmup/pausa (un hitch di boot non inchioda più dpr=1). Auto-update confronta `/version.json` con `__BUILD_VERSION__` del codice in esecuzione e ricarica solo a tab nascosta. CSS morto rimosso (95.2→87.9 KB). Fix deadlock latente in `useNeuralSource`: `source` era letto da un ref al render → path GL fermo su "boot" senza un re-render esterno. Smoke test: `node scripts/verify.mjs`.
- **PORTFOLIO — ottimizzazione totale** (2026-10-13, branch `perf/total`). Lighthouse mobile da 69/96/100/92 a **96/100/96*/100** (desktop 99–100); FCP 1.8 s, LCP 2.4 s, TBT 90–140 ms, CLS 0. Probe WebGPU in un worker (`gpuProbe.worker.ts`): il primo `navigator.gpu` sul main thread bloccava ~70 ms. Staging in tre onde (first paint → hero/motore → motore assestato → sezioni) con predicato `engineReady || !canvasVisible` + deadline 3 s. Terminal: autoscroll in rAF (niente layout forzato nel commit). Badge dello skeleton ritirato sotto il lucchetto (`html.lock-up`), audio solo dopo user activation, scramble solo `inView && booted`, robots.txt + sitemap.xml, aria-label sull'input terminale. *BP 96 locale = solo 403 della GitHub API per rate limit esaurito dai test. E2E Playwright 12/12 PASS. **In produzione** dopo il deploy di `b44c880`: mobile **95/100/100/100** (FCP 1.5 s, LCP 2.2 s, TBT 190 ms, CLS 0), desktop **99/100/100/100**. Repo GitHub restano richiesti dal browser: il limite 60/h è per IP del visitatore e la cache di sessione ne usa 1.
- **PORTFOLIO — diagnosi fluidità** (2026-12-03, solo misura, nessun fix). A/B headless sul live (`scratchpad/ab.mjs`, `raster.mjs`, `biglayers.mjs`, scroll nativo forzato). **149 layer compositi, 124 disegnanti, 45.5 Mpx** su viewport da 1.3 Mpx: reveal `view()` = 118 ragioni (ActiveOpacity/Translate), `Overlap` 27→43, `BackdropFilter` 15; `main.main-content` è un layer da 8 Mpx per Overlap. Spike GPU `DoEndRasterCHROMIUM` **73–104 ms**. Hitch main thread **56 ms** = tick di `useScrambleText` → `playTypeTick()` → primo `AudioContext` costruito a metà scroll. Lo snap JS (wheel non passivo + lock 480 ms) maschera il costo: a scroll nativo p95 4.3→10.5 ms, max 121 ms. Mobile 4×: il canvas vale **587 ms di script** su una passata (707→121) e max frame 56→92 ms. Grain/blur/blend/infinite singolarmente ≈ 0 sul frame time di una GPU desktop forte.
- **PORTFOLIO — fluidità, solo ingegneria** (2026-12-04, zero modifiche estetiche/sonore). Main thread svuotato: (1) haptic scroll legge `scrollY` nell'handler `scroll` invece che in un rAF dopo le scroll-timeline → niente style+layout forzato (259 ms/passata mobile 4×); (2) `AudioContext` costruito in idle dopo la user activation (WebKit `GestureEvent`: ancora nel gesto), rumore bianco **un solo buffer da 1 s** suonato a offset casuale con `start(t, off, dur)` (44 → 1 `AudioBuffer` per passata, stessi 9 toni / 44 burst / stesse durate); (3) scramble scrive il `nodeValue` del text node, zero commit React; (4) `offscreenAnimations` scansiona solo i target di `animationstart`, non `document.getAnimations()`; (5) **ARMILLA in worker**: `armilla.ts` renderer DOM-free, `armilla.worker.ts` + `transferControlToOffscreen`, fallback sul main thread se manca o se il worker fallisce (stato rigiocato), canvas creato per effect run (StrictMode); (6) dissolve hero/neural con `visibility: hidden` all'ultimo frame. A/B caldo `warm.mjs` 3 run: **mobile 4× script 683→441 ms (−35%), layout 58→50, p95 9.2→8.4, p99 12.1→10.2**; desktop script 134→101 (−25%), frame invariati. Screenshot base/new identici (3 percorsi armilla), titoli finali identici, `verify.mjs` GL+GPU puliti. (7) Secondo passaggio, stessa classe di (1): snap (`useSnapScroll` resync), `scrollProgress` e `BackToTop` (fallback) campionano `scrollY` nell'evento `scroll` e consegnano nel rAF; `innerHeight` di `scrollProgress` letto nel flush perché su `resize` il listener precede l'invalidazione. Residuo a 120 Hz = GPU (blend/backdrop, ~149 layer, canvas neurale al refresh), non quantificabile dal codice.
- **PORTFOLIO — campo neurale WebGPU in worker** (2026-12-08, zero modifiche estetiche). `NeuralMeshGPU.tsx` è ora un host DOM (3.4 KB, zero three): wrapper + dissolve, canvas `transferControlToOffscreen`, size via ResizeObserver, pointer in NDC come R3F, flag store → messaggi. `neuralGPU.worker.ts` (867 KB, bundle unico contro 1.4 MB di chunk three sul main) rende con rAF proprio: stesse opzioni renderer, `NoToneMapping`/sRGB, camera di default R3F, oggetti creati nell'ordine di commit R3F (l'id chiude il sort trasparente), clock azzerato a ogni cambio frameloop, DprGovernor identico applicato a inizio frame successivo, hit plane z=0 sostituito da ray∩plane. Engine + step per-frame condivisi in `neuralGPUEngine.ts` (i due percorsi non possono divergere). Worker spawnato alla valutazione del chunk (download/eval di three dietro il boot). Fallback: `NeuralMeshGPUInline` (il vecchio R3F, lazy) se manca OffscreenCanvas, WebGPU o rAF nel worker, o su qualsiasi errore; il GPUBoundary verso GL resta. HUD: `webgpu:worker`. `verify.mjs` GPU pulito (sparisce anche il warning `THREE.Clock`), `scripts/verify-offload.mjs` worker vs inline forzato: entrambi puliti, glow e repulsione al puntatore identici.
- **PORTFOLIO — campo neurale WebGL/WASM in worker** (2026-12-09, zero modifiche estetiche). Runtime offscreen condiviso `neuralOffscreen.ts` (`serve(build)`: tick, governor, size, messaggi) e host generico `neuralHost.tsx` per entrambi i percorsi; `NeuralMeshGL.tsx` è ora l'host (0.85 KB), `neuralGL.worker.ts` (536 KB) riproduce fog/onda/glow/nodi/linee/impulsi del vecchio R3F nello stesso ordine, shader estratti in `neuralGLShaders.ts` e condivisi col fallback `NeuralMeshGLInline.tsx`. HUD `wasm-worker:offscreen`, LINKS via messaggio `conn` (250 ms). `verify-offload.mjs` 4/4 puliti (gpu/gl × worker/inline), screenshot GL worker≡inline salvo fase degli impulsi. Reveal `view()` lasciati intatti: tagliarne i layer con un IO-band rompe la parità sotto jank del main thread (lo scroll composito avanza, la classe no).
- **PORTFOLIO — lock senza lag al boot** (2026-12-09, zero modifiche estetiche). Causa: stalli su `CrGpuMain` del processo GPU (congelano ogni frame compositor, ripple incluso) e layout a freddo delle sezioni sotto la mano (cursore custom e tilt sono main thread). (1) `neuralEarly.ts` spawna il worker GPU dall'entry e `gpuDevice.ts` chiede adapter+device come primo atto, passato a three (`device`): un solo client WebGPU, il probe worker separato (~90 ms in più) sparisce dove vince WebGPU. (2) Pipeline scaldate prima del primo frame, una per task GPU: `await compileAsync` (glow e fog inclusi) + compute con dispatch a zero, uno per frame; prima 150+65 ms in un flush, ora 17–30 ms ciascuna. (3) `handAtRest.ts`: lo staging delle sezioni aspetta anche il puntatore fermo 300 ms (pazienza 2.5 s), non solo la pressione. Visita ripetuta: stalli GPU 86/93/34 → 91/32, nessun long task main >15 ms con mouse in moto sul lock.
- **Terreno mosaicato e in scena in Blender** — 1106 × 540 celle da 5 m, **zero buchi a terra**, lago separato dalla maschera d'acqua; import via `importgis.asc_file`: 597 240 vertici, quote 64.0–416.1 m, render guardati (`tools/gis/mosaic.mjs`, `tools/gis/import_dtm.py`).

---

## MISURATO

| | |
|---|---|
| arena | 5.42 × 2.61 km = **14.15 km²** in EPSG:32632, 73× la v1 |
| dislivello | lago ~65 m → Monte Luppia 415.6 m (misurato nel DTM) |
| edifici OSM dentro | **1728**, di cui **0** con `height`, 58 con `levels` (3.4%) |
| edifici rilevati dentro (layer 13337) | **2181**, agg. feb 2022 — 0 con quota, Z geometriche tutte a 0 |
| **corpi di fabbrica con quote** (GeoDBT `UN_VOL`) | **4859**, gronda e piede al **100%** — altezze p10 2.2 / mediana 4.9 / p90 10.8 m |
| piede rilevato meno terreno LiDAR | mediana **-0.60 m** — due rilievi indipendenti che concordano |
| terreno a 5 m (la sorgente reale) | 0.57 M punti · 1.13 M triangoli |
| convergenza del meridiano | **1.217°** → 116 m di scarto sull'estensione E-O |
| DTM: `nodata` sul lago | fino all'**89%** di un tile — corretto, il LiDAR non penetra l'acqua |
| Blender | 5.2.1 LTS, Python 3.13.13 |
| GDAL / PyProj / QGIS | **assenti**, e non bloccanti: la reproiezione la fa il nostro codice |
| build portfolio | `vite build` exit 0, 657 ms; `dist/index.html` senza un byte di three/garda/rapier |

---

## IN CORSO

Nessuno. Il terreno è in scena e verificato a occhio e coi numeri.

---

## BLOCCO

| blocco | sblocca |
|---|---|
| ~~Altezze degli edifici~~ | **RISOLTO** — GeoDBT `UN_VOL`, 4859 corpi con gronda e piede al 100% |
| **Facciate degli edifici** | nessun dato pubblico le dà. Kit modulare + trim sheet + materiali TSL + foto dell'Architetto |
| **Cortili interni** | il mio import li riempie: usa solo l'anello esterno. Risolto passando a `importgis.shapefile` |
| **Roccia della Rocca** | non è nel dato a 5 m, e un 1 m su Garda non esiste. Va scolpita su fotografia |
| GDAL | non bloccante oggi. Lo diventa solo se si vuole che sia BlenderGIS a reproiettare EPSG:6876 |

---

## PROSSIMO — uno solo

**Rifare l'import degli edifici con `importgis.shapefile`.** Misurato: 30.7 s
per tutto il lotto, estrusione nativa da `UN_VOL_AV` (che coincide esattamente
con gronda − piede), e soprattutto **gestisce gli anelli interni**. Il codice a
mano usa solo l'anello esterno: gli edifici con cortile escono pieni. È un
difetto vero, trovato confrontando l'addon col mio codice invece di difenderlo.

Poi i tetti a falda. Tutti i dati ci sono: terreno rilevato, piante rilevate,
gronda e piede rilevati. Manca l'alzato vero della copertura — oggi i corpi
hanno il tetto piatto. La regola della v1 vale ancora e va applicata sulla
pianta: falda a 21 gradi, gronda a sbalzo 38 cm, una sola formula che genera
mesh e collisione.

Subito dopo: portare terreno e città a tile nel browser e misurare il frame
budget. Solo allora l'ottimizzazione ha senso.

---

## DECISIONI

- **Perimetro dal brief visivo, bbox dai dati** — San Vigilio + Luppia + Rocca, confine comunale, mai a occhio.
- **Terreno = heightmap con LOD**, non mesh unica. La base è a 5 m e costa poco; tiling e LOD servono per gli edifici e per il dettaglio d'autore.
- **Edifici da CTRN, mai da `Get OSM`** — 0 altezze su 1728. È la differenza fra Garda e una Garda inventata.
- **La reproiezione la fa il nostro codice**, verificato, non l'addon. Ma **l'import lo fa l'addon**: shapefile con estrusione e quota da campo, gestione degli anelli interni inclusa.
- **`elevSource='FIELD'` con `UN_VOL_QB`, mai `'OBJ'`** — il raycast sul terreno appiattirebbe la quota di piede rilevata su quella del DTM, buttando il dato migliore.
- **L'ortofoto non è la texture ravvicinata** — a 0.25 m/px l'arena farebbe 239 Mpx. Serve a 1 m/px per il fondale, e come sorgente di maschere che pilotano materiali procedurali.
- **La v1 resta nel repo** — archivio, non zavorra.
- **Niente mesh estratte da Google** — vincolo di licenza, dal giorno uno.
- **Portfolio: frame economici, mai cap di FPS.** Si misura con metriche CPU (layout, style, script, long task) quando la GPU è condivisa: i tempi-frame headless con un gioco aperto sono rumore.

---

## TRAPPOLE PAGATE IN QUESTA SESSIONE — non ripagarle
- **Spike GPU 70–100 ms nel primo passaggio headless = compilazione shader Skia a profilo freddo** (D3DCompile via ANGLE), assenti nel secondo passaggio e cachati su disco nel Chrome reale. Misurare sempre a caldo (`warm.mjs`: passata 1 scarta, passata 2 misura).
- **`useAppStore` ↔ `lib/audio` si importano a vicenda**: in `audio.ts` nulla a top-level può leggere lo store (`bindUiBus()` gira mentre lo store valuta → `getState` di undefined, pagina morta in build). Leggerlo solo dentro callback.
- **Gate "reveal a riposo" (togliere `view()` alle sezioni assestate) misurato peggiore**: più repaint del layer padre. Revertito.
- **Il Browser pane del desktop aperto sul sito contamina i benchmark headless**: stessa GPU. Con il pane aperto jank 20%, chiuso 0.8%. Chiudere ogni tab prima di misurare.
- **Il benchmark con lo snap JS attivo non misura lo scroll**: il lock da 480 ms mangia le rotelle. Misurare forzando lo scroll nativo (wheel non passivo filtrato in `addInitScript`).
- **Lighthouse (lantern) conta nel grafo LCP pessimista ogni richiesta partita prima dell'FCP osservato**: i moduli JS dominano FCP/LCP simulati. CSS asincrono + mount differito misurato **peggiore** (perf 92–95, CLS 0.019): scartato.
- **`WebGPURenderer.init()` avvia un rAF permanente suo** (`Animation.start`: `info.reset` + `nodeFrame.update` a ogni vsync, anche col canvas fermo). Sul main thread è un costo che non si spegne: un motivo in più per tenere il renderer nel worker.
- **Un canvas trasferisce il controllo una volta sola**: con StrictMode l'elemento si crea dentro l'effect, mai in JSX. E `setSize` dopo il render nello stesso task svuota il frame prima del commit: le variazioni di dpr si applicano a inizio frame.
- **`'gpu' in navigator` non invoca il getter; `navigator.gpu` sì**, e a freddo sincronizza col processo GPU (~70 ms main thread).
- **Playwright con `colorScheme: light`**: il tema chiaro mette `canvasVisible=false`, il frameloop non produce frame, `engineReady` non arriva mai. Lo staging deve accettarlo.
- **`border-breathe` del terminale (unica animazione infinita in paint) non si isola a pixel esatti**: anello fratello in layer proprio = conflazione AA sugli angoli arrotondati (Δ fino a 19/255); figli del frame in layer = snap subpixel (frame a y .625, pallini spostati). Guadagno misurato ~4 ms/s paint + 1 ms/s raster desktop: non vale la parità. Lasciata com'è.
- Un hook che ritorna `ref.current` scritto in un effect consegna `null` al primo render e non causa re-render: se il consumer sblocca solo leggendolo, è deadlock mascherato da re-render incidentali. Stato, non ref.

- **EPSG:6876 ha `k0 = 1`, non 0.9996.** Applicare il fattore di scala UTM al
  fuso 12 sposta la northing di **~2 km**: abbastanza da mettere la Rocca in
  mezzo al lago. Non produce errori — produce `nodata` plausibili.
- **Il nord UTM non è il nord geografico**: 1.217° di convergenza a Garda,
  116 m sull'estensione dell'arena. La bbox in lat/lon non è un rettangolo in UTM.
- **L'elenco tile "per Comune" di IDT2 è incompleto ai bordi**: i tile del
  margine sud ed est di Garda appartengono a Bardolino e Costermano.
- **Non esiste un DTM a 1 m su IDT2.** Solo DTM5, DTM25, LiDAR 5 m.
- **BlenderGIS senza GDAL/PyProj reproietta solo UTM/WGS84/WebMercator.**
  Su altri CRS ricade su un servizio web e fallisce con `ApiKeyError`.
- **Il nome cartella `BlenderGIS-2215` col trattino non rompe nulla**: il
  codice usa sempre `__package__`. Nessun rename necessario.
- **La geoscene va messa sullo stesso CRS del file importato**: se coincidono,
  BlenderGIS non invoca reproiezione e lavora offline senza GDAL.
- **`predefCrsJson` è una lista di triple**, non un dizionario. Senza registrarci
  il CRS, l'enum `fileCRS` dell'import resta vuoto.
- **Blender 5.2: l'engine è `BLENDER_EEVEE`**, non `BLENDER_EEVEE_NEXT`.
- **`manualChunks` su Rolldown cattura le dipendenze del gruppo**: `motion` si era preso React. Usare `codeSplitting.groups` con `priority`.
- **`startTransition` attorno a un `set` di zustand non fa nulla** (useSyncExternalStore è sempre sincrono): la soglia va specchiata in `useState`.
- **Senza materiale EEVEE usa un diffuse quasi bianco**: con luce radente il
  render va in clipping e sembra che il terreno non abbia rilievo.

---

## ASSUNZIONI ATTIVE

- La CTRN copre l'arena estesa come copriva il nucleo: **assunto**. La v1 ne aveva 606 unità su 1.5 km².
- I numeri di fisica della v1 (corsa 6.29 m/s, stacco 1.36 m) sono **precedenti a Rapier**: da rimisurare.
- Il quadtree LOD regge il frame budget: **non misurato**, è la soglia della slice sul terreno in scena.
- Le condizioni d'uso del DTM IDT2 permettono di ridistribuire derivati: **da verificare** prima di pubblicare.
