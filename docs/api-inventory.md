# API inventory for `PLAN-resolve-montage-ia.md`

> Phase 0, step 6/7 of `../../PLAN-resolve-montage-ia.md`. Every signature below is copied from the
> `.pyi` actually installed on this machine, never recalled from memory (the project's own rule:
> "Before writing any Lua, read the shipped docs"). Line numbers are in
> `C:\ProgramData\Blackmagic Design\DaVinci Resolve\Support\Developer\Scripting\DaVinciResolveScript.pyi`
> on Resolve Free **21.2.2.9**, Windows 11 — re-check them against the installed copy on a different
> build before trusting a line number. "Mesuré" rows were run live via `run_lua` against the bridge
> (0.4.0) against the open scratch project ("New Project 1"); the Lua is kept in `.out/probe_*.mjs`
> (git-ignored, throwaway) for re-running, not in the test suite.

## Corrections importantes par rapport au plan

Le plan (§1.0, Phase 0 step 6, Phase 4) suppose `TimelineItem:SetProperty(key, value)` /
`GetProperty(key)` et `Project:SetSetting(key, value)` / `GetSetting(key)`, à la clé. **Ce n'est pas
ce que ce `.pyi` expose** :

| Supposé par le plan | Réel (mesuré dans le `.pyi`) |
|---|---|
| `TimelineItem:SetProperty(key, value)` / `GetProperty(key)` | `TimelineItem:SetProperties(dict)` / `GetProperties()` — tout le dictionnaire à la fois (pyi:3058-3063), déjà la convention documentée dans `CLAUDE.md` pour `GetSettings()` |
| `Project:SetSetting(key, value)` / `GetSetting(key)` | `Project:SetSettings(dict)` / `GetSettings()` (pyi:2374-2377) |
| `Timeline:SetSetting(key, value)` / `GetSetting(key)` | `Timeline:SetSettings(dict)` / `GetSettings()` (pyi:2869-2872) |
| « L'option Output Blanking est-elle accessible par une clé de réglage de la timeline ? » (Q4) | Ce n'est pas une clé de réglage : c'est une méthode dédiée **par clip**, `TimelineItem:SetOutputBlanking({Top,Bottom,Left,Right})` / `GetOutputBlanking()` (pyi:3262-3267), plus `SetUseTimelineForOutputBlanking(bool)` / `GetUseTimelineForOutputBlanking()` (pyi:3268-3273) |

Conséquence pour la Phase 4/5 : tout outil `set_clip_properties` doit lire l'état courant avec
`GetProperties()`, fusionner les clés demandées, puis `SetProperties(merged)` — jamais une seule
clé isolée, sous peine d'écraser les autres propriétés du clip (bug de premier ordre à éviter dans
le snippet Lua).

**Trouvailles non prévues par le plan**, aussi dans le `.pyi` de cette version, qui simplifient
plusieurs phases :

- `TimelineItem:GetFades()` / `SetFades({FadeIn, FadeOut})` (pyi:3280-3285) : durée de fondu en
  entrée/sortie **directement par clip**, sans passer par la richesse de l'import `.otio` (Q2) ni
  par Fusion. Change le risque "L'import .otio perd des transitions" (§9) : les fondus simples n'ont
  plus besoin de l'import pour exister, `add_fade` peut être un outil autonome de la Phase 4.
- `TimelineItem:SmartReframe()` (pyi:3205-3207) : recadrage par suivi du sujet, **fait par Resolve
  lui-même**, pas par `[B] reframe_plan`/OpenCV. Nécessite d'abord que la timeline soit au bon ratio
  avec `timelineInputResMismatchBehavior = "scaleToCrop"` (mentionné dans sa propre docstring).
  À mesurer avant de construire `[B] reframe_plan` : si `SmartReframe` donne un résultat correct,
  toute la Phase "vertical/9:16" simplifie énormément (plus besoin de MediaPipe/OpenCV côté [B]).
- `TimelineItem:Stabilize()`, `RippleDeleteSilence()`, `ApplyAutoColor()`/`SetAutoColorEnabled()`,
  `AnalyzeAudioLevels(standard)`, `GetVoiceIsolationState()`/`SetVoiceIsolationState()` (pyi:3142,
  3163-3174, 3202-3204, 3253-3258, 3286-3288) : stabilisation, suppression des silences, balance
  automatique, isolation de voix, tous exposés par script sans passer par `[B]`.
- `AudioDialogueLeveler*`, `AudioVoiceIsolation*` dans `TimelineItemProperties` (pyi:1422-1437) :
  les mêmes fonctions audio, mais via `SetProperties` plutôt qu'un appel dédié — à choisir entre les
  deux aux Phase 4/7.

## Q1 à Q6 — où ça en est

| # | Question | Statut | Résultat |
|---|---|---|---|
| Q1 | `ExportCurrentFrameAsStill` fonctionne-t-il depuis le pont ? | **mesuré : oui** | `project:ExportCurrentFrameAsStill(path)` → `true`, fichier PNG réellement écrit (6 232 017 octets sur un plan "Solid Color" plein cadre 4K), lu ensuite par Node (`existsSync`/`statSync`) à l'extérieur de Resolve. Testé en `.png` uniquement ; `.jpg`/`.tif` non essayés. Le fichier atterrit bien dans `workspace_root` si le chemin donné y pointe (le chemin n'a pas besoin d'être dans l'état du pont) |
| Q2 | `ImportTimelineFromFile` en `.otio` conserve-t-il fondus, pistes multiples, overlays, sourdine ? | **partiellement mesuré** | Un aller-retour réel (`Timeline:Export` → `MediaPool:ImportTimelineFromFile` du même fichier) sur une timeline à 2 plans simples (même clip, deux plages source, un seul track vidéo) conserve exactement la structure : 2 items de type `video` avant et après, aucune perte. **La richesse (transition, overlay sur V2, fondu) reste non mesurée** : la tentative de construire une Cross Dissolve (`TimelineItem:AddTransition`) a échoué silencieusement (`nil`, pas d'erreur — probablement faute de marge source : les deux plans utilisaient des plages contiguës sans recouvrement pour la transition) et l'ajout d'un plan sur V2 via `AppendToTimeline(..., recordFrame=...)` a aussi échoué silencieusement ; les deux sont à corriger côté script de test (valeurs de `recordFrame`/marge de montage), pas forcément une limite de Resolve ou de l'OTIO. `TimelineItem:SetFades` (ci-dessus) réduit l'enjeu pour les fondus simples : ils n'ont plus besoin de dépendre de la réponse à Q2 |
| Q3 | Les compositions Fusion sont-elles modifiables par script ? | **mesuré : oui, y compris le vrai scripting Fusion (`comp:AddTool`, `comp:GetToolList`, `tool:SetInput`/`GetInput`) depuis l'hôte Scripts-menu** | `TimelineItem:AddFusionComp()` renvoie `nil` sur un clip "Solid Color" (type `generator`) mais un objet `userdata` réel sur un clip de type `video`. `Timeline:InsertFusionCompositionIntoTimeline()` (trouvé dans le `.pyi`, absent du plan) crée un item "Fusion Composition" vide directement, sans média : son comp (`GetFusionCompByIndex(1)`) répond avec succès à `comp:GetAttrs()`, `comp:AddTool("Background")` et `comp:GetToolList()` — **le scripting Fusion côté composition, que ce fichier qualifiait de "hors périmètre, non mesuré", fonctionne en fait depuis le pont**, ce qui change largement la Phase 6 : les titres/transitions Fusion ne sont pas limités aux modèles `.setting` prêts, voir la section Phase 6 ci-dessous pour le détail (texte, police, couleur, mais pas encore les images clés/`BezierSpline`, non mesurées). `TimelineItem:SmartReframe()` a aussi été essayé sur un clip vidéo réel : l'appel ne lève pas d'erreur mais renvoie `false` (pas de reframe effectué) sans avoir d'abord mis `timelineInputResMismatchBehavior = "scaleToCrop"` comme sa docstring l'exige — à refaire avec ce réglage avant de conclure |
| Q4 | L'option Output Blanking est-elle accessible par une clé de réglage de la timeline ? | **mesuré : non — mais mieux, une méthode dédiée existe** | Aucune des 159 clés de `project:GetSettings()` ni des 159 clés de `timeline:GetSettings()` ne contient "blank", "pillar" ou "letterbox". En fait Output Blanking est une méthode par clip : `TimelineItem:SetOutputBlanking`/`GetOutputBlanking` (voir "Corrections" ci-dessus) |
| Q5 | Existe-t-il une clé de volume audio par clip ? | **mesuré (dans le `.pyi`) : oui** | `TimelineItemProperties.AudioVolume: float` (-100.0 à 30.0 dB) et `AudioVolumeEnabled: bool` (pyi:1408-1411), réglables via `SetProperties`. Le repli Phase 7 (musique pré-mixée uniquement par `[B]`) n'est plus la seule option : un outil `set_clip_audio` dans [A] peut régler le niveau directement |
| Q6 | Quelles clés de propriété existent vraiment dans `SetProperty` (désormais `SetProperties`) pour cette version ? | **mesuré (dans le `.pyi`) : liste complète** | `TimelineItemProperties` (pyi:1348-1445) : `TransformEnabled`, `Pan`, `Tilt`, `ZoomX`, `ZoomY`, `ZoomGang`, `RotationAngle`, `AnchorPointX/Y`, `Pitch`, `Yaw`, `FlipX/Y`, `CroppingEnabled`, `CropLeft/Right/Top/Bottom`, `CropSoftness`, `CropRetain`, `DynamicZoomEnabled`, `DynamicZoomEase`, `CompositeEnabled`, `CompositeMode`, `Opacity`, `LensCorrectionEnabled`, `Distortion`, `RetimeAndScalingEnabled`, `RetimeProcess`, `MotionEstimation`, `Scaling`, `ResizeFilter`, `AudioVolumeEnabled`, `AudioVolume`, `AudioPanEnabled`, `AudioPan`, `AudioPitchEnabled`, `AudioPitchSemiTones/Cents`, `AudioVoiceIsolationEnabled/Amount`, `AudioDialogueLeveler*` (5 clés), `TransitionType/Category/Duration/Alignment` (lecture/écriture partielle, voir leurs docstrings individuelles pour ce qui est en lecture seule) |

**Point d'attention mesuré en marge de Q3** : `Timeline:InsertGeneratorIntoTimeline("Solid Color")`
fonctionne et crée un `TimelineItem` sans aucun média importé — pratique pour continuer à mesurer
(Q2, Q3 avec un clip `video` réel n'est pas remplaçable par un générateur) sans toucher à un vrai
projet.

## Signatures par domaine (plan §Phase 0 step 6)

### Navigation

| Appel | Signature (`.pyi`) | Statut |
|---|---|---|
| `Project:GetCurrentTimeline` | `def GetCurrentTimeline(self) -> Timeline` (pyi:2266) | existe, déjà utilisé par le pont |
| `Timeline:SetCurrentTimecode` | `def SetCurrentTimecode(self, timecode: str) -> bool` (pyi:3349) | existe, non mesuré par ce projet |
| `Timeline:GetCurrentTimecode` | `def GetCurrentTimecode(self) -> str` (pyi:3346) | existe |
| `Resolve:OpenPage` | `def OpenPage(self, pageName: str) -> bool` (pyi:2047) | existe ; CLAUDE.md note déjà qu'un rendu laisse Resolve sur Deliver sans appel à `OpenPage` |

### Capture

| Appel | Signature (`.pyi`) | Statut |
|---|---|---|
| `Project:ExportCurrentFrameAsStill` | `def ExportCurrentFrameAsStill(self, filePath: str) -> bool` (pyi:2440) | **mesuré fonctionnel** (Q1) |
| `Timeline:GrabStill` | `def GrabStill(self) -> GalleryStill` (pyi:2854, aussi 3361/3679 sur d'autres classes) | existe, non mesuré (nécessite ensuite `GalleryStillAlbum:ExportStills`) |
| `GalleryStillAlbum:ExportStills` | `def ExportStills(self, galleryStill: list[GalleryStill], folderPath: str, filePrefix: str, format: str) -> bool` (pyi:3559) | existe, non mesuré |

### Médias

| Appel | Signature (`.pyi`) | Statut |
|---|---|---|
| `MediaStorage:AddItemListToMediaPool` | `def AddItemListToMediaPool(self, itemInfos: list[MediaStorageItemInfo]) -> list[MediaPoolItem]` (pyi:3628) | existe, non mesuré |
| `MediaPool:ImportMedia` | `def ImportMedia(self, clipInfos: list[ImportClipInfo]) -> list[MediaPoolItem]` (pyi:2554) | existe, non mesuré (voir `ImportClipInfo` pour les champs exacts avant de l'utiliser) |
| `MediaPool:AddSubFolder` | `def AddSubFolder(self, folder: Folder, name: str) -> Folder \| None` (pyi:2479) | existe ; CLAUDE.md note déjà qu'il rend le nouveau dossier courant et autorise les doublons |
| `MediaPool:SetCurrentFolder` | `def SetCurrentFolder(self, folder: Folder) -> bool` (pyi:2488) | existe |
| `MediaPoolItem:GetClipProperty` / `SetClipProperty` | `def GetClipProperty(self, propertyName: str \| None = None, options: ClipPropertyOptions \| None = None) -> str \| ClipProperties` / `def SetClipProperty(self, propertyName: str, propertyValue: str) -> bool` (pyi:2674/2677) | existe — **ce sont bien des méthodes à la clé, contrairement à `TimelineItem:SetProperties`** ; ne pas confondre les deux conventions |

### Timeline

| Appel | Signature (`.pyi`) | Statut |
|---|---|---|
| `MediaPool:CreateEmptyTimeline` | `def CreateEmptyTimeline(self, name: str, timecode: str \| None = None) -> Timeline \| None` (pyi:2500) | existe, déjà utilisé par le pont (`acquire_channel`) et par les sondes de cette session |
| `MediaPool:CreateTimelineFromClips` | `def CreateTimelineFromClips(self, name: str, clipInfos: list[CreateTimelineClipInfo]) -> Timeline` (pyi:2494) | existe, non mesuré |
| `MediaPool:AppendToTimeline` | `def AppendToTimeline(self, clipInfos: list[AppendClipInfo]) -> list[TimelineItem]` (pyi:2497) | existe, non mesuré |
| `MediaPool:ImportTimelineFromFile` | `def ImportTimelineFromFile(self, filePath: str, importOptions: ImportOptions \| None = None) -> Timeline` (pyi:2503) | **mesuré fonctionnel** sur un `.otio` marqueur-seul, y compris écrit à la main (pont 0.4.0) ; richesse (Q2) non mesurée |
| `Timeline:DuplicateTimeline` | `def DuplicateTimeline(self, timelineName: str) -> Timeline` (pyi:2851) | existe |
| `Timeline:AddTrack` / `SetTrackName` | `def AddTrack(self, trackType: TrackType, subTrackType: str \| None = None) -> bool` / `def SetTrackName(self, trackType: TrackType, trackIndex: int, name: str) -> bool` (pyi:2803/2848) | existe |
| `Timeline:SetSettings` / `GetSettings` | `def SetSettings(self, settings: TimelineSettings) -> bool` / `def GetSettings(self) -> TimelineSettings \| ProjectSettings` (pyi:2872/2869) | **corrige le plan** (qui disait `SetSetting`/`GetSetting`) ; 159 clés mesurées sur la timeline de test, aucune de blanking |
| `Timeline:Export` | `def Export(self, fileName: str, exportType: TimelineExportType, exportSubtype: TimelineExportSubtype) -> bool` (pyi:2866) | existe, déjà utilisé par le pont (canal de réponse) |

### Clip dans la timeline

| Appel | Signature (`.pyi`) | Statut |
|---|---|---|
| `TimelineItem:SetProperties` / `GetProperties` | `def SetProperties(self, properties: TimelineItemProperties) -> bool` / `def GetProperties(self) -> TimelineItemProperties` (pyi:3058/3061) | existe — **corrige le plan**, voir "Corrections importantes" |
| `TimelineItem:SetClipEnabled` / `GetClipEnabled` | `def SetClipEnabled(self, enabled: bool) -> bool` / `def GetClipEnabled(self) -> bool` (pyi:3181/3178) | existe |
| `TimelineItem:SetClipColor` | `def SetClipColor(self, colorName: ClipColor) -> bool` (pyi:3091) | existe |
| `TimelineItem:SetFades` / `GetFades` | `def SetFades(self, fades: FadeInfo) -> bool` / `def GetFades(self) -> FadeInfo` (pyi:3283/3280) | existe, **non prévu par le plan**, voir "Trouvailles" |
| `TimelineItem:SetOutputBlanking` / `GetOutputBlanking` | `def SetOutputBlanking(self, outputBlanking: OutputBlanking) -> bool` / `def GetOutputBlanking(self) -> OutputBlanking` (pyi:3262/3265) | existe, **répond à Q4 mieux que prévu** |
| `TimelineItem:SmartReframe` | `def SmartReframe(self) -> bool` (pyi:3205) | existe, non mesuré, **candidat pour remplacer `[B] reframe_plan`** |

### Couleur

| Appel | Signature (`.pyi`) | Statut |
|---|---|---|
| `TimelineItem:SetCDL` / `GetCDL` | `def SetCDL(self, CDL: CDL) -> bool` / `def GetCDL(self, nodeIndex: int) -> CDL` (pyi:3127/3130) | existe |
| `TimelineItem:CopyGrades` | `def CopyGrades(self, tgtTimelineItems: list[TimelineItem]) -> bool` (pyi:3160) | existe |
| `TimelineItem:AddVersion` / `LoadVersionByName` | `def AddVersion(self, versionName: str, versionType: int) -> bool` / `def LoadVersionByName(self, versionName: str, versionType: int) -> bool` (pyi:3121/3118) | existe |
| `Graph:SetLUT` / `GetNumNodes` / `ApplyGradeFromDRX` / `ResetAllGrades` | `def SetLUT(self, nodeIndex: int, lutPath: str) -> bool` / `def GetNumNodes(self) -> int` / `def ApplyGradeFromDRX(self, path: str, gradeMode: int, applyToAllLayers = False, keyframeMode = Resolve.KEYFRAME_MODE_ALL) -> bool` / `def ResetAllGrades(self) -> bool` (pyi:3571/3568/3607/3610) | existe ; `TimelineItem:GetNodeGraph(layerIdx=None) -> Graph` (pyi:3208) est le point d'entrée |
| `Project:RefreshLUTList` | `def RefreshLUTList(self) -> bool` (pyi:2428) | existe |

### Fusion

| Appel | Signature (`.pyi`) | Statut |
|---|---|---|
| `TimelineItem:AddFusionComp` | `def AddFusionComp(self) -> FusionComp` (pyi:3010) | **mesuré : renvoie `nil` sur un clip générateur**, voir Q3 |
| `TimelineItem:ImportFusionComp` / `GetFusionCompByIndex` | `def ImportFusionComp(self, path: str) -> FusionComp` / `def GetFusionCompByIndex(self, compIndex: int) -> FusionComp \| None` (pyi:3097/3004) | existe, non mesuré |
| `Timeline:InsertFusionCompositionIntoTimeline` | `def InsertFusionCompositionIntoTimeline(self) -> TimelineItem` (pyi:2890) | **mesuré fonctionnel** : crée un item "Fusion Composition" vide (pas de média requis), voir Q3 |
| `FusionComp` (classe) | `class FusionComp: ...` (pyi:3834) — **aucune méthode documentée dans ce `.pyi`** (normal : c'est l'API Fusion elle-même, un autre produit que l'API de scripting Resolve) | **mesuré fonctionnel malgré tout** : `comp:GetAttrs()`, `comp:AddTool(name)`, `comp:GetToolList()` répondent tous depuis l'hôte Scripts-menu ; `tool:GetAttrs().TOOLS_RegID`/`TOOLS_Name` et `tool:SetInput(key, value)`/`GetInput(key)` aussi (voir Phase 6 ci-dessous) |

### Titres et générateurs

| Appel | Signature (`.pyi`) | Statut |
|---|---|---|
| `Timeline:InsertGeneratorIntoTimeline` | `def InsertGeneratorIntoTimeline(self, generatorName: str) -> TimelineItem` (pyi:2884) | **mesuré fonctionnel** avec `"Solid Color"` (type `generator`, pas de média requis) |
| `Timeline:InsertFusionGeneratorIntoTimeline` | `def InsertFusionGeneratorIntoTimeline(self, generatorName: str) -> TimelineItem` (pyi:2887) | existe, non mesuré |
| `Timeline:InsertTitleIntoTimeline` / `InsertFusionTitleIntoTimeline` | `def InsertTitleIntoTimeline(self, titleName: str) -> TimelineItem` / `def InsertFusionTitleIntoTimeline(self, titleName: str) -> TimelineItem` (pyi:2896/2899) | **mesuré** : pas de liste documentée (ni `.pyi`, ni README), sondé empiriquement avec les noms visibles dans le bac Titres de l'interface. Voir Phase 6 ci-dessous pour le détail par nom |

### Sous-titres

| Appel | Signature (`.pyi`) | Statut |
|---|---|---|
| `Timeline:CreateSubtitlesFromAudio` | `def CreateSubtitlesFromAudio(self, autoCaptionSettings: AutoCaptionSettings \| None = None) -> bool` (pyi:2902) | existe, non mesuré |
| `MediaPoolItem:TranscribeAudio` | `def TranscribeAudio(self, useSpeakerDetection: bool \| None = None, transcribeAsNestedClip = False) -> bool` (pyi:2683) | existe dans ce `.pyi` (contrairement à l'hypothèse du plan "probablement Studio seulement") — **le `.pyi` ne distingue pas Free/Studio** ; à confirmer par un essai réel, pas par la présence de la signature |

### Projet

| Appel | Signature (`.pyi`) | Statut |
|---|---|---|
| `ProjectManager:ExportProject` / `SaveProject` | `def ExportProject(self, projectName: str, filePath: str, withStillsAndLUTs = True) -> bool` (pyi:2215) / `def SaveProject(self) -> bool` (pyi:2188) | existe |
| `Project:SetSettings` / `GetSettings` | `def SetSettings(self, settings: ProjectSettings) -> bool` / `def GetSettings(self) -> ProjectSettings` (pyi:2377/2374) | **corrige le plan** (qui disait `SetSetting`/`GetSetting`) ; 159 clés mesurées, voir `ProjectSettings` (pyi:656) pour la liste complète incluant `timelineInputResMismatchBehavior` |

### Rendu

| Appel | Signature (`.pyi`) | Statut |
|---|---|---|
| `Project:SetRenderSettings` / `LoadRenderPreset` / `AddRenderJob` / `StartRendering` / `GetRenderJobStatus` / `GetRenderPresetList` | pyi:2368/2326/2350/2341/2380/2323 | existe, déjà utilisé par `render_current_timeline`/`get_render_status` |

## Mesures restantes avant de fermer la Phase 0

Un vrai clip vidéo (`C:\Users\Azaie\Videos\Timeline 1.mp4`, 1920x1080, 25 fps, 432 images, H.264
8 bits) était déjà présent dans le projet scratch ("New Project 1") — probablement un reliquat
d'une passe de `claude_diag`/smoke test antérieure — et a servi à mesurer Q3 ci-dessus sans qu'il
soit nécessaire de demander un fichier à l'utilisateur.

1. Q2, volet richesse : reconstruire la Cross Dissolve et l'overlay V2 qui ont échoué
   silencieusement ici (probablement `recordFrame`/marge de montage mal calculés côté script de
   sonde, pas une limite de Resolve) et refaire l'aller-retour export/import pour voir si la
   transition et l'opacité survivent.
2. `SmartReframe()` avec `timelineInputResMismatchBehavior = "scaleToCrop"` réglé au préalable —
   décide si `[B] reframe_plan` (OpenCV) reste nécessaire ou peut être abandonné.
3. `AppendToTimeline`/`CreateTimelineFromClips`/`ImportMedia` avec un fichier fraîchement importé
   (pas déjà dans le Media Pool), pour fixer les champs exacts de
   `AppendClipInfo`/`CreateTimelineClipInfo`/`ImportClipInfo` avant d'écrire
   `import_media`/`append_clips` (Phase 4).

Aucun de ces trois points ne bloque le début de la Phase 1 (`backup_project`, `duplicate_timeline`,
`create_timeline`, `get_timeline_settings`), qui n'a besoin d'aucune des réponses Q1 à Q6.

## Phase 2 (capture) : mesure complémentaire

`Timeline:SetCurrentTimecode(timecode)` (pyi:3349), utilisé par le nouvel outil `capture_frame` pour
se positionner avant un `ExportCurrentFrameAsStill` (Q1), **mesuré fonctionnel en direct** : appelé
avec `tl:GetStartTimecode()` sur la timeline de test, renvoie `true`, et `GetCurrentTimecode()`
confirme ensuite le nouveau positionnement avant l'export du fichier `.png`. Aucune conversion
image/timecode n'est faite côté serveur : l'appelant fournit directement une timecode dans le format
de la timeline (obtenu par exemple via `get_timeline_items` ou `tl:GetStartTimecode()`/
`GetCurrentTimecode()` en `run_lua`), ce qui évite d'avoir à gérer le drop-frame ici.

## Phase 4 (import/append) : mesure du point 3 des « Mesures restantes »

**Correction importante, mesurée en direct avec un fichier jamais importé auparavant** (`icon.png`
du dépôt, puis le vrai fichier vidéo du projet ré-importé sous un chemin déjà connu) :
`MediaPool:ImportMedia(clipInfos)` **renvoie `nil` (pas d'erreur, juste `nil`) avec la forme du
`.pyi`** (`{ { FilePath = path } }`, le `ImportClipInfo` documenté), mais **renvoie bien une
`list[MediaPoolItem]` de longueur 1 avec une liste de chemins bruts** (`{ path }`, l'ancienne
convention de l'API Python/Lua) — confirmé aussi via `MediaStorage:AddItemListToMediaPool({ path })`
qui fonctionne avec cette même forme. Le `.pyi` documente la forme dict comme la seule, mais elle ne
fonctionne pas sur ce build : `import_media` doit envoyer une liste de chemins bruts, pas de dicts
`ImportClipInfo` (qui ne sert donc à rien ici, y compris `StartIndex`/`EndIndex` pour les séquences
d'images, non testés).

`MediaPool:AppendToTimeline` avec `startFrame`/`endFrame` (forme `AppendClipInfo` du `.pyi`) est en
revanche **mesuré fidèle** : `GetLeftOffset()`/`GetRightOffset()`/`GetDuration()` du `TimelineItem`
renvoyé correspondent exactement à la plage source demandée. `trackIndex` seul (sans `recordFrame`)
place le clip **à la suite du dernier élément de cette piste**, comme le nom « Append » le suggère ;
`recordFrame` combiné à `trackIndex`/`mediaType` a donné des résultats incohérents selon les essais
(échec silencieux une fois, succès une autre fois avec les mêmes valeurs) — **pas assez fiable pour
un premier `append_clips`**, qui doit donc s'en tenir à `trackIndex` + `startFrame`/`endFrame` sans
`recordFrame`, et vérifier que la piste cible existe déjà (sinon l'erreur doit le dire, pas planter).

## Phase 4 (trim/delete) : `TimelineItem:SetStart`/`SetEnd`, `Timeline:DeleteClips`

**Mesuré en direct** sur un `TimelineItem` générateur (`Solid Color`, non lié à un media) et un
`TimelineItem` lié à un media (`icon.png` importé puis ajouté par `append_clips`), dans un timeline
jetable : `SetStart(frame)`/`SetEnd(frame)` (pyi:2965/2968) prennent une frame absolue sur la
timeline, fonctionnent identiquement sur les deux types d'item, et Resolve recalcule
`GetLeftOffset()`/`GetRightOffset()`/`GetSourceStartFrame()`/`GetSourceEndFrame()` pour l'item lié à
un media sans appel supplémentaire. Une requête invalide (`SetStart` au-delà de la fin courante de
l'item, `SetRightOffset(-5)`) renvoie `false` et ne change rien à l'état de l'item — jamais
d'exception Lua. `SetLeftOffset`/`SetRightOffset` (pyi:2992/2995, uniquement pour les items liés à
un media) confirment le sens documenté : une valeur plus grande **réduit** la portion de source
exposée (donc raccourcit l'item) en gardant le bord opposé fixe. `trim_timeline_item` n'utilise que
`SetStart`/`SetEnd` (la forme générique, valable pour tout type d'item) ; `SetLeftOffset`/
`SetRightOffset` ne sont pas exposés pour l'instant, le cas d'usage visé (raccourcir un clip sur la
timeline) étant déjà couvert. Le `.pyi` prévient qu'étendre un item par-dessus un voisin sur la même
piste **l'écrase** : `trim_timeline_item` reprend donc le même garde-fou `confirm=true` que
`delete_timeline_items`, plutôt que la voie « pas de confirmation » d'`append_clips`/`add_marker` qui
n'écrasent jamais rien d'existant.

`Timeline:DeleteClips(timelineItems, rippleDelete)` (pyi:2824) a été **mesuré en direct** sur l'item
importé-puis-ajouté : la recherche par `unique_id` à travers toutes les pistes/tous les types
(vidéo, audio, sous-titre) retrouve l'item, la suppression renvoie `true` et l'item disparaît bien de
`get_timeline_items` ensuite ; un `unique_id` inconnu renvoie une erreur claire plutôt qu'un
`DeleteClips({})` silencieux.

## Phase 4 (set_clip_properties) : `TimelineItem:SetProperties`/`GetProperties`

**Mesuré en direct** sur le même item lié à un media (`icon.png` ajouté par `append_clips`) et sur un
item générateur (`Solid Color`) : `SetProperties`/`GetProperties` (pyi:3058/3061,
`TimelineItemProperties` pyi:1348) **ne fonctionnent pas sur un item générateur** — `GetProperties()`
y renvoie `{}` et `SetProperties` y renvoie `false`, quelles que soient les clés envoyées. Sur l'item
lié à un media, `Pan`/`ZoomX`/`CroppingEnabled`/`CropLeft`/`Opacity`/`CompositeEnabled`/
`RotationAngle`/`FlipX` ont tous été **mesurés fonctionnels**, individuellement et combinés dans un
même appel ; une valeur hors plage (`ZoomX = 500`, documenté 0.0–100.0) est **silencieusement
ramenée à la borne** (`100`) plutôt que refusée. Fait notable et contraire à l'intuition : la valeur
par défaut mesurée de `ZoomX`/`ZoomY` est `1` (pas `100`, qui serait un zoom x100) — le `.pyi` donne
la plage mais pas la valeur neutre. Les clés `Audio*` (`AudioVolume`, `AudioVolumeEnabled`, etc.)
**n'apparaissent même pas** dans le dict retourné par `GetProperties()` pour un item ajouté sur une
piste vidéo seule (probablement parce que l'audio du clip source n'a pas été lié à un item sur une
piste audio) ; `SetProperties` avec une clé `Audio*` ou une clé totalement inconnue renvoie `false`
sans jamais lever d'exception Lua. En conséquence `set_clip_properties` n'expose que le sous-ensemble
mesuré (Transform, Crop, Opacity/CompositeEnabled) et pas `CompositeMode` (une constante
`resolve.COMPOSITE_*` dont les valeurs numériques ne sont pas documentées), `Audio*`, `Pitch`/`Yaw`,
`LensCorrection`, `RetimeAndScaling`/`DynamicZoom` (non mesurés ou non applicables ici).

## Phase 4 (set_clip_color / set_clips_enabled / add_markers_batch)

**Mesuré en direct** sur l'item lié à un media (`icon.png` ajouté par `append_clips`) : `TimelineItem:
SetClipColor("Orange")` (pyi:~3090) puis `ClearClipColor()` (pyi:~3096) fonctionnent tous les deux et
sont rapportés dans `changed`/`failed` par unique_id, jamais par exception. `SetClipEnabled(false)`
puis `SetClipEnabled(true)` (pyi:~3182) fonctionnent de la même façon ; aucune des deux API n'a été
testée sur un item générateur dans cette session (contrairement à `SetProperties`, rien dans le
`.pyi` ne suggère qu'elles en dépendent, mais ce n'est pas mesuré).

`Timeline:AddMarker` en boucle (`add_markers_batch`) confirme, sur la même timeline `bridge-smoke`,
le fait déjà mesuré dans la Phase 1 pour `add_marker` : une frame déjà occupée fait échouer
`AddMarker` (renvoie `false`) sur ce build (21.2.2.9) — le marqueur dupliqué échoue, les autres
marqueurs du même appel batch sont ajoutés normalement et le résultat distingue `added`/`failed` par
frame plutôt que d'échouer tout l'appel. Aucun des deux (colonne couleur, enabled, marqueurs batch)
n'a de garde `confirm` : chaque changement est trivialement réversible en rappelant l'outil avec
l'état inverse (ou en republiant le marqueur), comme `set_clip_properties`.

## Phase 4 (find_clip)

Il n'existe aucune méthode de recherche récursive dans le `.pyi` : `find_clip` marche donc l'arbre de
chutiers lui-même (`Folder:GetSubFolderList()` récursif depuis `MediaPool:GetRootFolder()`) et
applique `MediaPoolItem:GetClipProperty()` à chaque clip de chaque chutier. **Mesuré en direct** : un
clip importé (`icon.png`) dans un sous-chutier `RLB_smoke_bin` est bien retrouvé par une
sous-chaîne insensible à la casse de `File Name`/`Clip Name` (`string.find(..., 1, true)`, recherche
texte brut et non motif, pour que des caractères comme `.` ou `(` dans un nom de fichier ne soient
jamais interprétés), avec le bon `bin_path` reconstruit pendant la récursion. Le mode `start_tc`
compare `GetClipProperty("Start TC")` à une chaîne exacte (`.pyi` ligne ~232, format
`"01:00:00:00"`) ; non mesuré plus en détail dans cette session (aucun clip de test n'a une valeur
Start TC distincte de zéro à comparer). Outil en lecture seule, sans garde `confirm`.

## Phase 4 (set_timeline_format)

Réutilise `Timeline:SetSettings({ useCustomSettings = "1", ... })`, déjà mesuré par `create_timeline`
(159 clés, Phase 0) mais appliqué ici à une timeline **existante** plutôt qu'à la création. **Mesuré
en direct** sur le projet de test (`New Project 1`, 25 fps, 1920×1080) : changer la résolution de la
timeline `bridge-smoke` à 1280×720 **en gardant le même frame rate** a réussi (`SetSettings` a
renvoyé `true`, `useCustomSettings` passe à `"1"` dans `after`), alors que `create_timeline` avec
23.976 fps **et** 3840×2160 avait été refusé par Resolve au moment de la création (voir la section
Phase 1/4 plus bas pour ce refus antérieur). Fait notable : Resolve semble accepter plus facilement
un changement de résolution seul sur une timeline déjà créée qu'une combinaison fps+résolution
inhabituelle dès la création — mais ceci n'est qu'une observation sur un seul projet de test, pas
une règle générale ; l'outil traite dans tous les cas un refus (`SetSettings` renvoie `false`) comme
un résultat d'erreur propre (`isError`), jamais une exception. Requiert `confirm=true` comme
`create_timeline`/`duplicate_timeline` puisqu'il change un réglage visible et permanent du projet.

## Phase 4 (import_timeline_file)

Réutilise `MediaPool:ImportTimelineFromFile`, déjà mesuré fonctionnel par le pont lui-même en 0.4.0
sur un `.otio` écrit à la main (voir CLAUDE.md « What this is »), mais ici pour une vraie timeline
de montage plutôt que pour le canal de requête interne. **Mesuré en direct** sur `New Project 1` :
importer un `.otio` minimal (un `Stack`/`Track` vide, sans clip ni marqueur, écrit à la main comme le
pont) avec `dry_run = true` réussit, ne laisse **aucune** timeline dans le projet après coup
(`MediaPool:DeleteTimelines` puis `Project:SetCurrentTimeline` pour restaurer la timeline qui était
courante avant l'import — exactement la même technique que celle du pont pour lire `next.otio`), et
`list_timelines` confirme bien l'absence de la timeline importée et que la timeline courante est
restaurée. Sans `dry_run`, avec `confirm = true`, l'import crée réellement une nouvelle timeline,
mesurée **devenir courante** (comme `ImportTimelineFromFile` dans le pont), listée par
`list_timelines` avec son propre `unique_id`. Le rapport « clips liés/manquants » parcourt chaque
piste (`GetItemListInTrack`) et teste `TimelineItem:GetMediaPoolItem()` par `pcall` ; non mesuré sur
un fichier contenant de vrais clips référencés par chemin (seul un document vide a été testé dans
cette session — mesurer ce cas avec un vrai `edit_plan`/`.otio` produit par `[B]` reste à faire).
`setProjectSettings` est toujours mis à `false` : un fichier étranger ne doit jamais changer les
réglages du projet ouvert (c'est le rôle explicite, séparé, de `set_timeline_format`).

**Bug trouvé par cette mesure en direct** (corrigé avant de documenter, pas une limite de l'API) :
la première version du snippet encodait `unique_id`/`became_current` avec l'idiome Lua
`cond and nil_or_false_value or fallback`, qui ne marche jamais quand la valeur du bras `then` est
`nil` ou `false` — Lua retombe alors systématiquement sur le `fallback`, donc `dry_run = true`
renvoyait quand même le `unique_id` de la timeline déjà supprimée. Le smoke test en direct (pas les
tests unitaires, qui ne passent jamais par le vrai pont) l'a détecté immédiatement. Corrigé en
réaffectant de vraies variables locales dans un `if dry_run then ... end` plutôt qu'en ternaire.

## Phase 4 (add_overlay, constantes resolve.COMPOSITE_*)

Le `.pyi` déclare 32 globales `resolve.COMPOSITE_*` (ligne 1909+) comme un simple `TypeAlias` à
`float`, sans jamais donner leurs valeurs numériques. **Mesuré en direct** (`run_lua` lisant chaque
globale) : 12 des 32 renvoient un nombre sur ce build, les 20 autres (ex. `COMPOSITE_COLOR_DODGE`,
`COMPOSITE_SATURATE`, `COMPOSITE_LUMA_MASK`) renvoient `nil` — probablement des constantes réservées
à une version Studio ou à un usage Fusion différent, non exposées côté script sur l'édition Free.
Valeurs mesurées et exposées (`COMPOSITE_MODES` dans `lua.ts`) : Normal=0, Add=1, Subtract=2,
Multiply=4, Screen=5, Overlay=6, HardLight=7, SoftLight=8, Darken=9, Lighten=10, Exclusion=13,
Hue=14 (notez l'absence de 3, 11, 12 : apparemment d'autres modes existent mais n'ont pas été
sondés, ou sont `nil` sur ce build). Ces valeurs sont maintenant exposées aussi par
`set_clip_properties` (`composite_mode`), qui n'avait, avant cette mesure, délibérément pas de champ
pour `CompositeMode` faute de valeurs connues.

`add_overlay` place un clip du Media Pool (par `unique_id`, trouvé récursivement comme dans
`append_clips`) sur une piste vidéo qui doit déjà exister (jamais d'`AddTrack`, non mesuré) via
`MediaPool:AppendToTimeline`, sans `recordFrame` pour la même raison que `append_clips` (résultats
incohérents mesurés précédemment), puis déplace l'item ajouté à la position demandée avec
`TimelineItem:SetStart`/`SetEnd`, puis applique `CompositeEnabled`/`CompositeMode`/`Opacity` via
`SetProperties` (le même mécanisme que `set_clip_properties`). **Mesuré en direct** sur
`bridge-smoke` (une seule piste vidéo existante) : déplacer l'item ajouté loin en avant (frame
100000, bien au-delà du contenu existant) avec `Screen` et opacité 70 a réussi du premier coup,
`CompositeMode` et `Opacity` confirmés dans `properties` après coup. Un refus de piste inexistante
(`track_index` 99 sur une timeline à 1 piste) renvoie la même erreur mesurée que celle d'`append_clips`.

**Piège d'ordonnancement SetStart/SetEnd** (anticipé, pas mesuré en échec — seul le cas « avant »
a été exercé par le smoke test, puisque la piste était vide) : contrairement à `trim_timeline_item`
qui ne change qu'une seule borne à la fois, `add_overlay` doit toujours changer les deux. Si on
appelle `SetStart` avant `SetEnd` alors que le nouveau début dépasse la fin actuelle de l'item, Resolve
refuse (même erreur que `trim_timeline_item` : « past its current end »). Le snippet choisit donc
l'ordre selon la direction du déplacement (`SetEnd` d'abord si on avance, `SetStart` d'abord si on
recule ou chevauche), de sorte que chaque appel ne dépend jamais de la valeur qu'on vient tout juste
de fixer pour l'autre borne. Requiert `confirm=true` : contrairement à `set_clip_properties`,
`add_overlay` ajoute un clip visible et permanent, ce n'est pas un simple changement de propriété
réversible.

## Phase 4 (set_cinematic_crop, Q4 répondu, constantes resolve.SCALE_*)

**Q4 de la planification** (« L'option Output Blanking est-elle accessible par une clé de réglage
de la timeline ? ») : **non**. `Timeline:SetOutputBlanking`/`GetOutputBlanking` sont une paire de
méthodes dédiées (comme `TimelineItem:SetProperties`), pas une clé lisible par `GetSettings()`.
**Mesuré en direct** sur `bridge-smoke` : le dictionnaire `{Top, Bottom, Left, Right}` accepte des
valeurs de blanking indépendantes par côté et les relit fidèlement après un `SetOutputBlanking`
explicite (`Top=20, Bottom=20` → relu `Top=20, Bottom≈20`, bruit flottant `19.999988555908203`
inclus — même type de bruit flottant que celui documenté plus bas pour `CropLeft`). Piège mesuré :
sur une timeline où le blanking n'a **jamais** été réglé explicitement, `GetOutputBlanking()` renvoie
par défaut `Bottom` et `Right` égaux aux dimensions **pleines** de la frame (ex. `Bottom=1080`,
`Right=1920` sur du 1920×1080), alors que `Top` et `Left` valent `0` — un défaut asymétrique et
contre-intuitif si on lit ces champs comme des « épaisseurs de blanking ». `set_cinematic_crop`
contourne ce piège en envoyant systématiquement les quatre clés explicitement à chaque appel
(jamais une clé omise), donc ne dépend jamais de ce défaut. Ce qui n'est **pas** mesuré : l'effet
visuel réel sur un rendu exporté (les pixels dans la zone de blanking sont-ils vraiment noircis à
l'export ?) — seul l'appel API et sa relecture ont été vérifiés, pas un fichier rendu inspecté
pixel par pixel.

`resolve.SCALE_*` (`.pyi` ligne 78, `TimelineItemProperties.Scaling`) : contrairement aux
`COMPOSITE_*`, **les 5 constantes se résolvent toutes** sur ce build : UseProject=0, Crop=1, Fit=2,
Fill=3, Stretch=4. Exposées comme `SCALE_MODES` dans `lua.ts`, et maintenant un champ `scaling` sur
`set_clip_properties`.

`set_cinematic_crop` calcule sa hauteur cible à partir de la largeur **actuelle** de la timeline
(`tl:GetSettings().timelineResolutionWidth/Height`, converties en nombres), arrondie au nombre pair
le plus proche (égalité arrondie vers le haut). Refuse avant tout changement si le ratio demandé ne
réduirait pas la hauteur (`target_height >= height`). Mode `bars` : un seul appel
`Timeline:SetOutputBlanking` sur la timeline entière (pas de boucle par clip). Mode `native` :
réutilise `Timeline:SetSettings` (le même appel que `set_timeline_format`) pour rétrécir la
résolution réelle de la timeline, puis boucle sur chaque item de chaque piste vidéo et appelle
`SetProperties({Scaling = 1})` (Crop) pour qu'il remplisse la frame rétrécie en coupant le surplus
plutôt qu'en ajoutant des bandes. **Mesuré en direct** sur `bridge-smoke` (1280×720 après le test de
`set_timeline_format` précédent, ratio 2.39 en bars puis 1.85 en native) : les deux modes réussissent
du premier coup ; le générateur « Solid Color » présent sur V1 échoue silencieusement
`SetProperties({Scaling=1})` (`items_failed` le liste), cohérent avec la mesure déjà faite sur
`set_clip_properties` que les items générateurs ne supportent pas `SetProperties`/`GetProperties`.
Demander deux fois le même ratio en mode `native` (la seconde fois sur une timeline déjà rétrécie à
cette hauteur) déclenche bien le refus « already narrower than or equal », confirmant que le calcul
relit la résolution réelle à chaque appel plutôt que de se fier à un état mis en cache.

**Effet de bord mesuré, pas un bug de cet outil** : rétrécir réellement la résolution de la timeline
(mode `native`) juste avant l'ancien test `set_clip_properties` (`crop_left=200`) fait apparaître un
bruit flottant qui n'apparaissait pas avant (`CropLeft` relu comme `200.00000000000003` au lieu de
`200` pile) — le test en direct tolère maintenant une petite tolérance plutôt qu'une égalité stricte,
cohérent avec l'encodeur JSON du pont qui utilise déjà `%.17g` pour les nombres non entiers (voir
CLAUDE.md, conventions Lua).

## Phase 5 (apply_lut, apply_cdl, apply_look, copy_grade, manage_grade_versions, reset_grades, list_luts)

Les sept outils de la table de la Phase 5 côté [A] (`color_qc` reste côté [B], hors de ce dépôt :
c'est une analyse d'image, pas un appel de scripting). Pipeline à nœuds fixes du plan (technique,
correction, look, finition) : ces outils agissent sur **un nœud donné par `node_index`**, c'est
l'appelant qui choisit quel nœud correspond à quelle étape du pipeline ; aucun outil ne crée ou
n'organise les nœuds lui-même (pas d'appel `Graph:AddNode` dans ce lot).

**`TimelineItem:SetCDL`** (`.pyi` ligne 176+, `CDL` TypedDict) : **mesuré en direct** sur
`bridge-smoke` — `GetCDL(1)` par défaut (identité) renvoie exactement
`{NodeIndex:1, Slope:"1.000000 1.000000 1.000000", Offset:"0.000000 0.000000 0.000000", Power:"1.000000 1.000000 1.000000", Saturation:1}` :
six décimales, séparées par un espace simple, sans signe pour les valeurs positives. `apply_cdl`
reproduit ce format exact (`luaCdlTriplet`, `%.6f` par canal) pour que `Slope`/`Offset`/`Power`
envoyés soient octet pour octet ce que `GetCDL` renverrait lui-même. `SetCDL` ne documente aucune
borne sur `node_index` (contrairement à `SetLUT`, voir plus bas) : un index hors limites est donc
simplement confié au booléen renvoyé par l'API, jamais pré-vérifié côté serveur. `Saturation` montre
le même bruit flottant `%.17g` que `CropLeft` ailleurs dans ce document (`1.1` relu
`1.100000023841858`) — attendu, pas un bug.

**`Graph:SetLUT(nodeIndex, lutPath)`** (`.pyi`, borne documentée `1 <= nodeIndex <= GetNumNodes()`) :
cette borne est **pré-vérifiée côté serveur** (contrairement à `SetCDL`) puisque le `.pyi` la donne
explicitement ; un `node_index` hors limites devient une entrée `failed` par item, jamais un appel
Lua qui plante. **Mesuré en direct** : un chemin de LUT vide (`lut_path = ""`) est une façon
fonctionnelle d'effacer le LUT du nœud (`SetLUT` renvoie `true`) ; `apply_lut` l'expose tel quel.
Aucun garde-fou N-Log/10 bits : le plan prévoit que `apply_lut` refuse un LUT N-Log sur un clip que
`probe_media` (côté [B], qui n'existe pas encore) n'a pas détecté comme N-Log ou 10 bits — en
attendant, l'appelant doit juger lui-même de la compatibilité du clip.

**Dossiers LUT** (`list_luts`, mesuré sur Windows ; macOS documenté-non-mesuré par symétrie) : le
dossier système `%PROGRAMDATA%\Blackmagic Design\DaVinci Resolve\Support\LUT` existe réellement sur
cette machine et contient 137 fichiers sous des sous-dossiers par fournisseur (`ACES/`, `Arri/`,
`Blackmagic Design/`, jusqu'à deux niveaux de profondeur, ex.
`Blackmagic Design/Blackmagic Gen 6 Film Looks/*.cube`), y compris le LUT Nikon N-Log que le plan
demande explicitement de vérifier (`N-Log_BT2020_to_REC709_BT1886_size_33.cube`) et deux LUT RED.
Extensions trouvées : `.cube` (122), `.ilut` (8), `.xml` (3, des descripteurs, pas des LUT
utilisables par `SetLUT` — exclus), `.olut` (2), `.dat` (2) ; `list_luts` ne garde que
`.cube`/`.ilut`/`.olut`/`.dat`. Le dossier utilisateur
`%APPDATA%\Blackmagic Design\DaVinci Resolve\Support\LUT` n'existe **pas** sur cette machine (jamais
peuplé d'un LUT personnalisé) : `list_luts` le tolère et renvoie `user_dir_exists:false` plutôt
qu'une erreur. **Mesuré en direct sur `bridge-smoke`** : `apply_lut` a trouvé et appliqué avec
succès un vrai LUT renvoyé par `list_luts`
(`Astrodesign\ALog to ARRI Log C.cube`), puis l'a effacé (`lut_path=""`) sans erreur.

**`resolve.KEYFRAME_MODE_*`** (`.pyi` ligne 12-13) : **mesuré en direct**, les trois constantes se
résolvent : ALL=0, COLOR=1, SIZING=2. Exposées comme `KEYFRAME_MODES` dans `lua.ts`, utilisées par
`apply_look`. Le `gradeMode` d'`ApplyGradeFromDRX`, lui, est un littéral simple documenté par le
docstring du `.pyi` (0=sans keyframes, 1=aligné sur le timecode source, 2=aligné sur les frames de
départ), **pas** une constante `resolve.*` — `apply_look` l'expose comme un littéral `grade_mode`
(`none`/`source_timecode`/`start_frames`) distinct de `keyframe_mode` pour ne pas mélanger les deux.
**Mesuré en direct sur `bridge-smoke`** : `ApplyGradeFromDRX` sur un chemin `.drx` inexistant renvoie
`false` proprement (pas d'exception), capturé comme une entrée `failed` par item
(`"ApplyGradeFromDRX returned false"`) ; le succès réel (un vrai fichier `.drx`) reste non mesuré,
faute d'un fichier `.drx` disponible sur cette machine (aucune PowerGrade Gallery trouvée).

**`TimelineItem:CopyGrades(tgtTimelineItems)`** : un seul booléen pour tout le lot de cibles, le
`.pyi` ne donne aucun résultat par cible — `copy_grade` renvoie donc un seul `ok`/`error` pour
l'appel entier plutôt qu'une liste `changed`/`failed`. **Mesuré en direct sur `bridge-smoke`** :
copie réussie d'un item vers un autre dans la même timeline.

**`AddVersion`/`LoadVersionByName`/`DeleteVersionByName`/`RenameVersionByName`** (`versionType` :
0=local, 1=remote) : trois découvertes mesurées en direct cette phase, sur le projet de secours
`"New Project 1"`, timeline `"Timeline 1"`, clip `"Timeline 1.mp4"` (nettoyé ensuite, voir plus
bas) :
1. **`AddVersion` n'impose aucune unicité de nom** : deux appels avec le même nom renvoient `true`
   tous les deux et les deux apparaissent dans `GetVersionNameList` (deux versions identiques
   `"RLB_probe_version"`).
2. **`DeleteVersionByName` échoue (`false`) sur la version actuellement chargée/active**, y compris
   quand ce nom existe (mesuré en tentant de supprimer la version qui venait d'être chargée par
   `LoadVersionByName`) — mais réussit (`true`) dès qu'une version différente a été chargée au
   préalable. `manage_grade_versions` documente ce piège dans le message d'erreur de l'action
   `delete` plutôt que de le pré-vérifier (aucun moyen API de savoir laquelle est « active » sans
   tenter l'opération).
3. **`LoadVersionByName` sur un nom inconnu** renvoie `false` proprement (pas d'exception).
`ResetAllGrades()` a été mesuré séparément et renvoie `true`. Toute cette exploration a été nettoyée
avant de continuer : chargement de `"Version 1"` (une version différente) pour pouvoir supprimer les
deux doublons `"RLB_probe_version"`, `SetCDL` remis à l'identité, `SetLUT(1, "")`,
`ResetAllGrades()` — `GetVersionNameList` confirmé réduit à `["Version 1"]` seul après coup. Le test
en direct (`bridge-smoke`) reproduit le point 2 avec `manage_grade_versions` lui-même : ajoute une
version, charge la version de base pour la rendre inactive, supprime la version ajoutée — jamais
l'inverse, pour ne jamais heurter ce piège sur de vraies données.

**Garde confirm** : seul `reset_grades` porte `(confirm)` dans la table du plan — les autres
(`apply_lut`, `apply_cdl`, `apply_look`, `copy_grade`, `manage_grade_versions`) écrasent le même
nœud/la même version et sont réversibles en rappelant l'outil avec d'autres valeurs ou en chargeant
une autre version ; `reset_grades` efface irréversiblement (pas d'appel « undo » équivalent).

**Découpage de fichiers (discipline CLAUDE.md)** : les six fonctions Lua de cette phase vivent dans
`src/lua/color.ts` (ré-exportées par `lua.ts`) et les sept outils dans `src/serverColor.ts`
(`registerColorTools`, appelé une fois depuis `createServer`), avec les aides `ok`/`fail`/`asList`/…
partagées désormais dans `src/serverSupport.ts` — `src/lua.ts` et `src/server.ts` dépassaient tous
les deux leur plafond de lignes une fois ces sept outils ajoutés en place.

**Mesuré en direct (suite complète de `bridge-smoke`)** : les sept outils (`list_luts`, `apply_lut`,
`apply_cdl`, `apply_look`, `copy_grade`, `manage_grade_versions`, `reset_grades`) ont tous été
exercés avec succès sur `"New Project 1"` (73 vérifications passées, 0 échec).

## Phase 6 (add_title) — titres Fusion

Mesures live (`.out/probe_titles.mjs`, `.out/probe_text.mjs`, `.out/probe_title_insert.mjs`,
`.out/probe_title_track.mjs`, `.out/probe_title_styles.mjs`, tous jetables/`.gitignore`, sur
`"New Project 1"`), qui corrigent une hypothèse implicite du plan (§Phase 6 : « titre... à un
timecode et pour une durée donnés » — qui se lit comme un placement non destructif en overlay ; ce
n'en est pas un, voir ci-dessous) :

- **Noms de titre acceptés** (aucune liste dans le `.pyi` ni le README ; sondés avec les noms
  visibles dans le bac Titres de l'interface) : `InsertTitleIntoTimeline` et
  `InsertFusionTitleIntoTimeline` acceptent tous deux `"Text"` et `"Scroll"` ; `"Lower 3rd"` et
  `"Standard"` renvoient `nil` sur les deux (absents de ce bac sur cette installation).
  `InsertFusionTitleIntoTimeline` accepte en plus `"Text+"` (que la version non-Fusion refuse).
- **Structure interne du comp selon le style** (`comp:GetToolList()`, `tool:GetAttrs().TOOLS_RegID`) :
  - `"Text+"` : un seul outil `TOOLS_RegID == "TextPlus"` (nommé `Template` dans le comp), dont
    l'entrée `StyledText` se lit/s'écrit par un simple `SetInput`/`GetInput` (texte par défaut :
    `"Custom Title"`). `Font`, `Size`, `Red1`/`Green1`/`Blue1` acceptent aussi `SetInput` sans
    erreur.
  - `"Scroll"` : **deux** outils `TextPlus` imbriqués dans un `GroupOperator` (probablement deux
    lignes de défilement) ; `add_title` n'en règle que le premier trouvé par `pairs()`, la seconde
    ligne reste au texte par défaut — limitation connue, pas un bug.
  - `"Text"` : pas de `TextPlus` du tout — un groupe `Text3D` complet (`LUTBezier`, `LUTLookup`,
    `LightSpot`, `Merge3D`, `Renderer3D`...) sans entrée de texte simple à régler ; `add_title`
    n'offre donc pas ce style.
- **Sémantique de l'insertion, mesurée et plus restrictive que ce que le plan laisse penser** :
  `InsertFusionTitleIntoTimeline` effectue un **INSERT avec répercussion (ripple)** à la position
  courante du curseur (`Timeline:GetCurrentTimecode`/`SetCurrentTimecode`), **toujours sur la piste
  vidéo 1**, quel que soit le nombre de pistes vidéo existantes (testé avec 2 pistes : l'item
  atterrit quand même sur V1, jamais V2) et qu'elle soit verrouillée ou non (`SetTrackLock("video",
  1, true)` fait juste renvoyer `nil` à l'insertion au lieu de rediriger vers une autre piste — pas
  de redirection, pas d'erreur non plus). **Il n'existe aucune méthode dans ce `.pyi` pour choisir
  la piste cible** (pas de `SetCurrentVideoTrack`/`SelectTrack`). Concrètement : insérer un titre
  scinde en deux le clip qui couvre le timecode visé et repousse tout ce qui vient après d'exactement
  la durée du titre (mesuré : un clip de 99 images scindé à l'image 50 donne 50 + 125 (titre) + 49 =
  224 images, la somme est préservée). `SetCurrentTimecode` avec un timecode antérieur au début de
  la timeline (par défaut `01:00:00:00`, donc p. ex. `00:00:00:50`) renvoie `false` sans bouger le
  curseur — à toujours vérifier avant l'insertion.
  **Conséquence directe pour `add_title`** : `timecode` est un paramètre obligatoire (pas de valeur
  par défaut « ajouter à la fin », qui aurait demandé de convertir une image absolue en chaîne
  timecode — non fait faute d'API de conversion trouvée) et le tool décrit explicitement ce
  comportement comme un INSERT avec répercussion, jamais comme un overlay sûr.
  Durée par défaut mesurée : 125 images à 25 fps (5 s), la durée par défaut des titres de Resolve ;
  `duration_s`, quand fourni, ne fait que raccourcir/allonger la fin de l'item via `tl:GetSettings().timelineFrameRate`
  (mesuré vivant : `duration_s=1` à 25 fps a donné exactement 25 images).
- **Propriétés de positionnement d'un item titre** : `TimelineItem:SetProperties({Pan=..., Tilt=...})`
  fonctionne identiquement sur un item titre/générateur que sur un clip vidéo (généralise la mesure
  Q6, qui ne portait que sur de la vidéo) — pas encore exposé par `add_title` (v1 se limite au
  texte/police/couleur/taille/durée ; le positionnement à l'écran reste une amélioration future).

**Garde confirm** : `add_title` requiert `confirm=true` — contrairement aux outils de couleur de la
Phase 5, ce n'est pas une simple écrasement d'un même emplacement réversible : l'insertion scinde un
clip et repousse tout ce qui suit sur la piste vidéo 1.

**Découpage de fichiers (discipline CLAUDE.md)**, dès le départ cette fois plutôt qu'après avoir
dépassé le plafond : la fonction Lua vit dans `src/lua/titles.ts` (ré-exportée par `lua.ts`) et
l'outil dans `src/serverTitles.ts` (`registerTitleTools`, appelé une fois depuis `createServer`
juste après `registerColorTools`) ; les tests dans `tests/toolsTitles.test.ts` plutôt que dans
`tests/tools.test.ts` (dont la marge sous son plafond de 1300 lignes était redevenue étroite après
la Phase 5) ; `StubBridge`/`rig()`/`structured()`/`text()`, jusque-là dupliqués dans ce seul fichier,
ont été extraits dans `tests/helpers/rig.ts` pour que ce nouveau fichier de test n'ait pas à les
recopier.

**Mesuré en direct (`bridge-smoke`, suite complète)** : `add_title` refuse sans confirm, puis insère
un titre `"Text+"` à `01:00:00:00` (début de la timeline, lu via `get_project_info`) avec police,
couleur et taille, tronqué à `duration_s=1`, soit exactement 25 images à 25 fps — toutes les
mesures ci-dessus confirmées par ce run (74 vérifications passées, 0 échec).

**Hors périmètre de cette implémentation, restant pour une session future** : les images clés
Fusion (`BezierSpline`, pour des transitions animées — §Phase 6 du plan, `add_fusion_transition`)
ne sont pas mesurées ; le positionnement à l'écran d'un titre via `Pan`/`Tilt`/`Center` du `TextPlus`
n'est pas exposé ; `add_lower_third`, `add_intro_outro`, `add_end_card` et `apply_fusion_template`
restent à construire.

## Phase 6 (add_logo) — placement d'un logo/filigrane

`add_logo` réutilise le mécanisme déjà mesuré d'`add_overlay` (`MediaPool:AppendToTimeline` +
`trackIndex`, puis `SetStart`/`SetEnd` pour le placer), donc pas soumis à la limitation « toujours
piste 1 » d'`InsertFusionTitleIntoTimeline` : `track_index` doit déjà exister (jamais `AddTrack`,
même raisonnement qu'`add_overlay`).

Deux faits mesurés en direct (`.out/probe_tilt.mjs`, `.out/png_measure.mjs`, jetables/`.gitignore`,
sur `"New Project 1"`), nécessaires pour le calcul de placement par coin/marge/largeur en %, puisque
le `.pyi` ne documente que la plage en pixels de `Pan`/`Tilt`, jamais leur signe ni comment ils
combinent avec `Scaling`/`ZoomX`/`ZoomY` et la résolution native d'un asset arbitraire :

- **Convention de signe de `Pan`/`Tilt`** : mesurée visuellement, pas devinée — un PNG (`icon.png`
  du dépôt, 512×512 RGBA) a été placé sur une timeline vide avec de grandes valeurs positives de
  `Tilt` puis de `Pan`, chaque still exporté (`Timeline:ExportCurrentFrameAsStill`) a été **relu
  avec l'outil Read (vision multimodale)** pour voir où l'image s'est déplacée. Confirmé : `Tilt`
  positif déplace l'image vers le **haut**, `Pan` positif vers la **droite** (convention X-droite/
  Y-haut standard, mais jamais énoncée dans le `.pyi`).
- **Formule de rendu avec `Scaling=Fit` (constante mesurée `2` dans `SCALE_MODES`) + `ZoomX=ZoomY=zoom`
  + `Pan=Tilt=0`** : mesurée au pixel près, pas estimée à l'œil — un décodeur PNG jetable
  (`.out/png_measure.mjs`, `zlib.inflateSync` + un-filtrage manuel des scanlines 8 bits non
  entrelacées, filtres 0 à 4 dont Paeth) a donné la bounding-box exacte du contenu visible (canal
  alpha) de `icon.png` : 448×429 px à l'intérieur de son canevas natif 512×512 (l'asset a donc une
  marge transparente intégrée). Rendu sur une timeline 1920×1080 à `zoom=1`, le contenu visible
  mesure **exactement** 945×905 px, soit `448*(1080/512)` et `429*(1080/512)` au pixel près —
  confirmant que c'est le **canevas natif complet** de l'asset (pas son contenu visible, que
  Resolve ne connaît pas) qui est mis à l'échelle par
  `fit_scale = min(timelineW/assetW, timelineH/assetH)` puis centré, `Pan`/`Tilt` déplaçant ce
  centre. `add_logo` résout `zoom` pour que `width_pct` porte sur la largeur native de l'asset (pas
  son contenu visible) ; un logo PNG avec beaucoup de marge transparente intégrée paraîtra donc plus
  petit que `width_pct` ne le suggère, et `margin_pct` se mesure jusqu'au bord natif de l'asset, pas
  jusqu'à son contenu visible, pour la même raison. Le placement par coin positionne le **centre**
  du rendu à `timelineMoitié - margin - renduMoitié` de part et d'autre du centre de l'image.

**Plage par défaut dangereuse, mesurée en direct** : quand `start_frame`/`duration_frames` sont
omis, `add_logo` positionne l'item sur `tl:GetStartFrame()`..`tl:GetEndFrame()`, c'est-à-dire
**toute la timeline courante** — `SetStart`/`SetEnd` étirant l'item sur cette plage **écrase tout ce
qui existait déjà sur cette piste vidéo**, le même comportement que `trim_timeline_item` documente
déjà (« extending past an adjacent item on the same track overwrites it »). Ceci a d'abord cassé le
run `bridge-smoke` : un premier passage (sans `start_frame`/`duration_frames`) a fait disparaître les
trois items déjà placés sur V1 (l'item ajouté en append, l'overlay et le titre) ; corrigé en donnant
un `start_frame`/`duration_frames` explicite, loin du contenu existant, au smoke test — exactement
comme `add_overlay` le fait déjà pour la même raison. La description de l'outil le dit explicitement :
omettre les deux n'est sûr que sur une piste vide.

**Garde confirm** : `add_logo` requiert `confirm=true`, comme `add_overlay` — il ajoute un clip
visible et permanent, sans annulation.

**Mesuré en direct (`bridge-smoke`, suite complète)** : `add_logo` refuse sans confirm, puis place
`icon.png` en bas à droite (`corner="bottom-right"`, `margin_pct=4`, `width_pct=10`, `opacity=80`)
loin du contenu existant sur V1 ; mesuré : `zoom≈0.185`, `pan≈524.8` (positif, donc à droite — cohérent
avec la convention mesurée ci-dessus), `tilt≈-254.3` (négatif, donc vers le bas), rendu 128×128 px —
toutes les mesures ci-dessus confirmées par ce run (75 vérifications passées, 0 échec).

**Hors périmètre, restant pour une session future** : `add_intro_outro`, `add_end_card`
(conventions d'assets de marque à définir) et `apply_fusion_template`/`add_fusion_transition`
(nécessite le scripting de `BezierSpline`, non mesuré) restent à construire ; voir la section
suivante pour `add_lower_third`, livré depuis.

## Phase 6 (add_lower_third) — incrustation de texte non destructive

`add_title` a une limitation documentée dans sa propre section ci-dessus : `InsertFusionTitleIntoTimeline`
place toujours sur la piste vidéo 1 et toujours en ripple-insert (jamais un overlay sur une autre
piste, jamais sans décaler le reste). `add_lower_third` contourne cette limitation par un mécanisme
mesuré en direct (sondes jetables `.out/probe_compound_title.mjs`, `.out/probe_textplus_inputs.mjs`,
`.out/probe_center_input.mjs`, `.out/probe_lowerthird_composite.mjs`, `.out/probe_composite_check.mjs`,
`.gitignore`, sur `"New Project 1"`) plutôt que supposé depuis le `.pyi` :

- **`CreateCompoundClip` est une méthode de `Timeline`, pas de `MediaPool`** — une confusion facile
  puisque le `.pyi` la documente juste après `Timeline:DeleteClips` (ligne 2860), toujours dans la
  classe `Timeline` (span 2729-2944), pas `MediaPool` (span 2477-2575). Premier essai
  (`mp:CreateCompoundClip(...)`) : `attempt to call method 'CreateCompoundClip' (a nil value)` ;
  corrigé en appelant `tl:CreateCompoundClip(...)` (ici `scratch:CreateCompoundClip(...)`, voir
  plus bas).
- **`Timeline:CreateCompoundClip(timelineItems, {name=...})` enveloppe un ou plusieurs
  `TimelineItem`s déjà placés sur une timeline en un seul nouvel item composite, et
  `compound:GetMediaPoolItem()` renvoie un `MediaPoolItem` réutilisable** (`GetClipProperty("Type")`
  lit `"Compound"`), replaçable n'importe où via le mécanisme déjà connu
  `MediaPool:AppendToTimeline({{mediaPoolItem=..., trackIndex=...}})` — une fois enveloppé, le titre
  devient un asset Media Pool ordinaire, plaçable sur n'importe quelle piste à n'importe quelle
  position, de façon non destructive.
- **`Timeline:DeleteClips(timelineItems, rippleDelete=true)` referme complètement le trou** —
  confirmé en direct : après un ripple-insert du titre sur une timeline jetable, son enveloppement en
  compound clip, puis `DeleteClips({compound}, true)`, la piste revient à `remaining_count: 0`
  (parfaitement propre).
- **Une fois enveloppé, `TimelineItem:GetFusionCompByIndex(1)` sur l'item COMPOSITE (pas l'item
  d'origine qu'il contient) renvoie `nil`** — le comp Fusion d'origine est imbriqué un niveau plus
  profond et n'est plus accessible depuis l'item externe (confirmé : `has_fusion_comp: false,
  tool_count: 0` après replacement du compound et tentative de lecture de son comp Fusion).
  **Conséquence directe pour l'implémentation** : texte/police/couleur doivent être réglés sur l'outil
  TextPlus **avant** l'enveloppement, jamais après ; un lower third déjà placé ne peut être que
  supprimé et reconstruit, jamais re-texté.
- **Le compound clip composite avec une vraie transparence alpha** quand il est placé sur une piste
  vidéo supérieure au-dessus d'un contenu différent sur une piste inférieure — prouvé par un test
  visuel dédié : timeline V1 = `icon.png` zoomé pour remplir le cadre, V2 = le compound clip du titre
  positionné près du bas via `Center`, still capturé avec `project:ExportCurrentFrameAsStill(path)`
  (noter : cette méthode est sur `Project`, pas `Timeline` — `tl:ExportCurrentFrameAsStill` n'existe
  pas ; un premier essai écrit comme
  `tl:ExportCurrentFrameAsStill and tl:ExportCurrentFrameAsStill(path)` a aussi révélé un piège Lua
  distinct, voir plus bas), puis **le PNG résultant relu avec l'outil Read (vision multimodale)** :
  le logo coloré en fond ET le texte blanc du lower third étaient visibles simultanément, confirmant
  un compositing par superposition réellement non destructif (pas un remplissage opaque plein cadre).
- **Piège Lua distinct, trouvé puis corrigé pendant cette même mesure** :
  `obj:method() and obj:method(x)` où `obj:method` est un appel par syntaxe deux-points ne peut pas
  être référencé sans invocation immédiate — `function arguments expected near 'and'`. Corrigé en
  appelant directement `project:ExportCurrentFrameAsStill(path)` (même usage que l'outil déjà livré
  `capture_frame`).
- **Les 309 inputs de `TextPlus`** ont été énumérés via `tool:GetInputList()` puis filtrés pour les
  clés liées à la position. `Center` est un input de table `{x, y, z}`, défaut `{0.5, 0.5, 0}`,
  confirmé réglable et relu à l'identique après `SetInput("Center", {0.5, 0.2})`. **Mesuré
  visuellement** (still d'un texte à `Center={0.5, 0.15}` rendu près du bas du cadre) que **l'axe Y va
  du bas vers le haut** (y faible = près du bas), la même convention bas-vers-haut déjà mesurée pour
  `Tilt` dans le travail sur `add_logo`, et l'axe X de gauche à droite, tous deux normalisés 0..1 par
  rapport au cadre quelle que soit sa résolution. **La justification horizontale par défaut du texte
  est à gauche**, donc `Center` est l'ancrage gauche du texte, pas son centre visuel — nuance
  documentée honnêtement plutôt que sur-affirmée ; c'est pourquoi `x_pct`/`y_pct` exposent cet input
  brut 0..100 plutôt qu'une énumération de coin, le comportement exact de l'ancrage sous différentes
  longueurs de texte et modes de justification n'étant pas autrement caractérisé. `Size` mesuré avec
  un défaut scalaire `0.09`. Les autres inputs de justification
  (`HorizontalJustificationLeft/Center/Right`, `VerticalJustificationTop/Center/Bottom`, etc.) se
  relisent à `0` via `GetInput` et n'ont pas été davantage caractérisés (traités comme des
  boutons/énumérations, hors périmètre pour la v1).
- **Une timeline jetable créée par `MediaPool:CreateEmptyTimeline(name)` sans réglages explicites
  hérite de la fréquence d'images/résolution par défaut du projet** — si la timeline cible réelle a
  été personnalisée via `set_timeline_format`, le minutage interne du compound clip peut légèrement
  diverger. Limitation connue de la v1, non mesurée davantage, pas bloquante.

**Conception qui en découle** : construire le titre Fusion sur une timeline jetable (nommée
`"RLB_lt_scratch_" .. tl:GetUniqueId()` pour une unicité garantie sans dépendre de
`os.time()`/`math.random`), régler texte/police/couleur/taille et position (`Center` via
`x_pct/100, y_pct/100`) sur l'outil TextPlus, étendre la durée de l'item jetable lui-même à au moins
`duration_frames` (puisque `SetEnd` sur l'item externe placé ne pourra ensuite jamais dépasser la
longueur native du compound clip), l'envelopper avec `CreateCompoundClip`, restaurer la timeline
réelle comme courante, supprimer la timeline jetable, puis placer l'item Media Pool résultant via
`AppendToTimeline` + `SetStart`/`SetEnd` (réutilisant le même ordre de déplacement bidirectionnel-sûr
qu'`add_logo`) sur la piste choisie, et enfin `SetProperties({CompositeEnabled=true,
CompositeMode=0, Opacity=...})`. En cas d'échec en cours de route, un helper Lua `abort(msg)` restaure
la timeline courante et supprime la timeline jetable avant de renvoyer `{ok=false, error=msg}` ; si le
placement sur la timeline réelle échoue APRÈS que le compound clip a été construit avec succès, le
résultat garde `media_unique_id` pour que rien ne soit perdu silencieusement (laissé dans le Media
Pool pour réutilisation manuelle).

**Même garde confirm qu'`add_logo`** (`confirm=true` requis) et **même défaut dangereux** : omettre
`start_frame`/`duration_frames` positionne sur toute la timeline courante, écrasant tout ce qui
existait déjà sur la piste — le smoke test passe donc un `start_frame`/`duration_frames` explicite,
loin du contenu existant, pour la même raison que pour `add_logo`/`add_overlay`.

**Bug trouvé uniquement par le smoke test en direct, jamais par les tests unitaires** : le code Lua
généré contenait `"texte littéral":sub(1, 40)` — en Lua, appeler une méthode directement sur un
littéral de chaîne sans parenthèses est une erreur de syntaxe (`'}' expected near ':'`), il faut
`("texte littéral"):sub(1, 40)`. Les tests unitaires ne font que vérifier par motif (regex) le texte
Lua généré, jamais ne le font réellement analyser par un parseur Lua, donc cette classe de bug n'est
visible qu'au smoke test en direct contre le vrai pont (`loadstring` échoue avant même la première
ligne d'exécution, donc l'échec est garanti sans effet de bord : aucune timeline jetable ni aucun
compound clip n'avait été créé). Corrigé en entourant l'appel de parenthèses.

**Mesuré en direct (`bridge-smoke`, suite complète)** : `add_lower_third` refuse sans confirm, puis
construit la timeline jetable, enveloppe le titre en compound clip, supprime la timeline jetable et
place le résultat sur V1 loin du contenu existant ; le smoke test confirme ensuite que la timeline
jetable a bien disparu et que le compound clip reste présent dans le Media Pool comme asset
réutilisable — toutes les mesures ci-dessus confirmées par ce run (77 vérifications passées,
0 échec).

**Hors périmètre, restant pour une session future** : `add_intro_outro`, `add_end_card` et
`apply_fusion_template`/`add_fusion_transition` restent à construire.

## Phase 6 (add_intro_outro) — insertion en tête/queue par décalage manuel

`add_intro_outro` place un clip du Media Pool en tête et/ou en queue de la timeline courante.
L'outro est un simple append (comme `add_overlay`/`add_logo` : toujours après ce qui existe déjà
sur la piste, donc sans risque de collision). L'intro, en revanche, demande une vraie insertion
avec décalage (« ripple ») de tout ce qui existe déjà — et aucune méthode de l'API ne fait cela
pour un clip arbitraire du Media Pool (seules `Insert*IntoTimeline` le font, pour des titres,
générateurs ou comps Fusion intégrés). Le mécanisme a donc été construit à la main, à partir de
plusieurs faits mesurés en direct sur `"New Project 1"` qui corrigent des hypothèses implicites :

- **Le ripple d'`InsertFusionTitleIntoTimeline` ne se limite pas à la piste vidéo 1.** Mesuré sur
  une timeline à 2 pistes vidéo portant le même contenu sur V1 et V2 : insérer un titre Fusion au
  milieu de V1 (après un `SetCurrentTimecode`) décale V1 **et** V2 de la durée du titre inséré — V2
  se retrouve scindé avec un vide à la place, sans nouvel item. Seul l'item inséré lui-même est
  limité à la piste 1 ; le ripple, lui, porte sur la timeline entière (toutes pistes vidéo, audio et
  sous-titres). C'est ce comportement qui a été reproduit à la main pour `add_intro_outro`.
- **`TimelineItem:SetStart`/`SetEnd` est dangereux pour un déplacement sur une longue distance
  au-dessus de contenu existant.** Reproduit en ajoutant un 3e item loin à droite sur une piste qui
  en contenait déjà deux, puis en tentant de le ramener à la frame 0 via `SetStart` puis `SetEnd` (ou
  l'inverse) : l'état intermédiaire (une seule borne déplacée, l'autre encore loin) crée une plage
  transitoire énorme qui écrase silencieusement tout contenu réel qu'elle traverse — les deux autres
  items ont disparu. L'astuce « déplacer l'autre borne en premier », qui suffit pour les petits
  déplacements adjacents utilisés ailleurs dans ce projet (`add_overlay`/`add_logo`/`add_lower_third`),
  ne protège pas contre ce cas : elle ne marche que pour un déplacement court, pas sur une distance
  arbitraire traversant du contenu réel.
- **`TimelineItem:SetPosition({trackIndex, startFrame}, moveLinkedItems, subframePrecision)` est
  atomique et sûr pour ce même déplacement longue distance.** Mesuré en ajoutant un item loin à
  droite puis en le téléportant à la frame 0 par-dessus du contenu intermédiaire réel via
  `SetPosition` : ce contenu intermédiaire reste intact (seul ce que la position finale recouvre
  légitimement est déplacé, comportement attendu). C'est le mécanisme retenu pour repositionner
  l'intro une fois la place ouverte.
- **La propriété clip `"Frames"` de `MediaPoolItem:GetClipProperty` n'est pas fiable pour connaître
  la durée de placement.** Sur `icon.png` (une image fixe), elle renvoie `"1"` (la longueur native du
  fichier), alors que `AppendToTimeline` lui donne par défaut ~125 frames (un réglage projet qui ne
  s'applique qu'au moment du placement, invisible depuis `GetClipProperty`). D'où l'adoption d'une
  mesure défensive, valable pour tout type de média : un append-puis-lift réversible (voir
  ci-dessous), plutôt qu'une lecture de propriété.

**Algorithme retenu**, en deux temps : d'abord tout valider sans rien muter, ensuite muter d'un
bloc.

1. **Validation (aucune mutation)** : pour chaque bout demandé (intro/outro), vérifier que
   `track_index` existe (`GetTrackCount("video")`), retrouver le clip par `unique_id` (parcours
   récursif du Media Pool), puis **sonder** : l'ajouter (`AppendToTimeline`) sur sa piste cible, lire
   sa durée réelle via `TimelineItem:GetDuration()` (seule source fiable, voir ci-dessus), puis le
   retirer aussitôt par `Timeline:DeleteClips({probe_item}, false)` (lift : retire l'item sans
   fermer le vide, donc sans aucun effet de bord si tout se passe bien). Si une sonde échoue, l'outil
   répond une erreur propre et rien n'a encore été modifié.
2. **Décalage (si intro demandée)** : parcourir chaque piste de chaque type
   (`video`/`audio`/`subtitle`), trier les items de chaque piste par `GetEnd()` décroissant, et
   décaler chacun de `+intro_frames` via `SetEnd` puis `SetStart`, dans cet ordre droite-à-gauche —
   généralisation à N items de l'astuce « déplacer l'autre borne en premier » déjà utilisée ailleurs,
   sûre ici car un décalage uniforme positif traité strictement de droite à gauche ne fait jamais
   chevaucher un item déjà déplacé avec un item pas encore traité. Si un seul `SetStart`/`SetEnd`
   échoue en cours de décalage, l'outil répond une erreur honnête nommant la piste/l'index concernés
   et prévient que la timeline peut être partiellement décalée, en recommandant `backup_project`/une
   inspection manuelle — aucune tentative d'annulation automatique, cohérent avec la philosophie du
   projet (Resolve n'a pas d'API d'undo).
3. **Placement de l'intro** : l'ajouter pour de vrai (elle atterrit loin à droite, après tout le
   contenu désormais décalé, donc sans aucun risque de collision), puis la repositionner au tout
   début via `SetPosition({trackIndex, startFrame})` — jamais `SetStart`/`SetEnd`, mesuré dangereux
   ci-dessus.
4. **Placement de l'outro (si demandée)** : un simple `AppendToTimeline` sur sa piste cible, après
   l'intro si les deux sont demandées ensemble (l'ordre ne change rien, l'append est toujours relatif
   à ce qui existe déjà).

**Limites assumées pour cette v1** : les marqueurs ne sont **pas** décalés avec l'intro (à
recréer après coup avec `add_markers_batch` si besoin — documenté dans la description de l'outil,
pas de tentative de les retrouver/décaler automatiquement). Si le clip possède de l'audio lié, le
comportement de `SetPosition`'s `moveLinkedItems=true` (son défaut) sur ce lien n'a pas été mesuré
faute d'asset porteur d'audio dans ce dépôt — documenté comme non mesuré/best-effort, jamais
présenté comme vérifié.

**Découverte annexe sur le gate regex de `check_server.sh`** : une première version de
`src/lua/bookends.ts` utilisait une fonction JS paramétrée par un `label` pour construire des noms
d'identifiants Lua (`${label}_track`, produisant littéralement le texte `intro_track`/`outro_track`
au moment de la génération). Le gate `check_server.sh` qui vérifie que toute valeur insérée dans une
chaîne Lua passe par `luaString()`/`luaInt()` a signalé un faux positif sur des lignes comme
`"intro" .. ": video track " .. ${label}_track .. " does not exist..."` : le regex ne distingue pas
un trou `${}` qui tombe entre deux littéraux Lua séparés par `..` (donc jamais réellement *dans* une
seule chaîne) d'un trou qui atterrit vraiment à l'intérieur de guillemets. Corrigé en réécrivant le
fichier pour n'utiliser que des gabarits entièrement séparés et codés en dur
(`introLookup`/`outroLookup`/`INTRO_PROBE`/`OUTRO_PROBE`/`INTRO_SHIFT_AND_PLACE`/`OUTRO_PLACE`),
avec des identifiants Lua littéraux `intro_`/`outro_` directement dans le texte du gabarit ; `${}`
n'est plus réservé qu'aux vraies valeurs utilisateur passées par `luaInt()`/`luaString()`.

**Mesuré en direct (`bridge-smoke`, suite complète)** : `add_intro_outro` refuse sans confirm et
sans au moins un de `intro`/`outro` ; sur une timeline jetable dédiée (jamais `bridge-smoke`
elle-même, pour ne pas perturber les positions de frame supposées par les vérifications
suivantes) portant deux clips `icon.png` avec un vide entre eux sur V1, l'appel avec intro et outro
simultanés place l'intro en tête à la frame de départ de la timeline, décale les deux clips
existants (et le vide entre eux) de la durée de l'intro (125 frames dans ce run), et ajoute l'outro
juste après le dernier élément décalé — les 4 items retrouvés dans l'ordre et aux positions
attendues. Confirmé aussi par un probe direct antérieur (`addIntroOutroSnippet` importé et appelé
tel quel contre le vrai pont, hors harnais de smoke) avec le même résultat, et par la suite Node
(120 tests passés, 5 ignorés) et le gate de bundle (46 outils).

**Hors périmètre, restant pour une session future** : `add_end_card` et
`apply_fusion_template`/`add_fusion_transition` restent à construire.

## Phase 6 (apply_fusion_template) — import d'une composition Fusion externe

`apply_fusion_template` importe un fichier `.comp` sur un item de la timeline
(`TimelineItem:ImportFusionComp`), trouvé par `unique_id` sur toutes les pistes. Contrairement à
`add_intro_outro`, qui a dû tout construire à la main faute de mécanisme d'insertion générique,
celui-ci existe déjà dans l'API — mais son comportement réel (activation, remplacement vs
composition) n'était documenté nulle part et a été mesuré en direct sur `"New Project 1"` :

- **`ImportFusionComp` active la composition importée immédiatement** : une capture d'image prise
  juste après l'appel, sans aucun `LoadFusionCompByName` explicite, reflète déjà le nouveau rendu.
  Un appel explicite à `LoadFusionCompByName` après coup n'a rien changé — confirmé inutile.
- **Un second import sur le même item REMPLACE sa composition existante au lieu de s'accumuler** :
  mesuré en import­ant deux titres différents ("FIRST" puis "SECOND") à la suite sur le même item —
  `GetFusionCompCount()` reste à 1 et `GetFusionCompNameList()` reste `["Composition 1"]` les deux
  fois, mais le rendu capturé change bien de "FIRST" à "SECOND". Comportement sur un item qui porte
  déjà 2 compositions ou plus (ajoutées à la main dans la page Fusion de Resolve) non mesuré.
- **Le nom interne Fusion d'une composition (`comp:GetAttrs().COMPS_Name`, ex. `"Composition4"`,
  un compteur global de session) diffère du nom que Resolve expose côté scripting
  (`GetFusionCompNameList()`, ex. `"Composition 1"`, propre à cet item) — seul le second doit servir
  à l'identifier depuis ce serveur.
- **Le point le plus important, découvert par une vraie capture d'image avant/après, pas supposé** :
  importer une composition de titre auto-suffisante (du genre que `add_title`/`add_lower_third`
  construisent via `InsertFusionTitleIntoTimeline`, sans nœud `MediaIn`) sur un clip porteur
  (`icon.png`) **remplace entièrement son rendu** par celui, auto-généré, du titre (fond noir et
  texte) — le contenu d'origine du clip disparaît purement et simplement de l'image capturée. Une
  première tentative, où le nœud `TextPlus` était simplement ajouté au comp sans être câblé à la
  sortie (`AddFusionComp()` + `AddTool("TextPlus")`, sans connexion), n'a RIEN changé au rendu (le
  nœud flottant n'affecte rien) — ce qui a d'abord fait croire, à tort, que l'activation nécessitait
  un appel explicite ; en réalité c'est le câblage du nœud, pas l'activation, qui manquait. Un
  `.comp` construit depuis la page Fusion d'un clip existant (où Resolve câble d'office une chaîne
  `MediaIn` → ... → `MediaOut`) composerait vraisemblablement par-dessus le métrage au lieu de le
  remplacer, mais ce cas n'a pas pu être mesuré : aucun fichier de ce genre n'existe dans ce dépôt.
  L'outil ne peut pas distinguer les deux cas depuis le seul chemin du fichier — documenté comme
  tel, à vérifier sur un clip jetable avant un usage réel.

**Conception retenue** : un appel simple — trouver l'item par `unique_id` (le même
`find_timeline_item` partagé que `trim_timeline_item`), `ImportFusionComp(comp_path)`, retourner
`comp_count`/`comp_names`. `confirm=true` requis : l'opération change le rendu visible du clip, et
peut le remplacer entièrement selon le fichier fourni. Nouveau domaine dès le départ
(`src/lua/fusionTemplate.ts` + `src/serverFusionTemplate.ts`), sans lien avec les mécanismes des
titres/logo/bookends.

**Mesuré en direct (`bridge-smoke`, suite complète)** : sur une timeline jetable dédiée (jamais
`bridge-smoke` elle-même), `apply_fusion_template` refuse sans confirm ; un titre Fusion prouvé est
construit via le vrai outil `add_title` à un timecode loin du clip cible, exporté avec
`TimelineItem:ExportFusionComp` (appel Lua brut, non exposé comme outil — exporter n'est pas le
besoin du plan, seulement importer), puis importé avec succès sur le clip cible, rapportant
`comp_count:1` et `comp_names:["Composition 1"]`. Un `unique_id` inconnu et un `comp_path` invalide
sont tous deux rapportés comme `isError`. 47 outils ; suite Node à 122 tests passés, 5 ignorés ;
gate de bundle à 47 outils.

## Phase 6 (add_end_card) — carte de fin en lecture seule de nouvelle mesure

`add_end_card` est une composition pure de mécanismes déjà mesurés pour `add_lower_third` : même
construction sur une timeline jetable (`InsertFusionTitleIntoTimeline`, texte/police/couleur/taille
sur le `TextPlus` via `SetInput("StyledText", ...)`/`"Center"`, puis `Timeline:CreateCompoundClip`
pour obtenir un `MediaPoolItem` réutilisable). Aucune mesure nouvelle n'a donc été nécessaire : la
seule décision de conception est l'abandon délibéré de la convention `start_frame`/
`duration_frames` omis = « toute la timeline courante » qu'utilisent `add_logo`/`add_lower_third` —
dangereuse et absurde pour une carte de fin, qui par définition vient après tout le reste.
`duration_frames` est donc un argument obligatoire : l'item est dimensionné à cette longueur exacte
par `SetEnd` avant le compoundage (même ordre critique que pour `add_lower_third` : une fois
compoundé, `TimelineItem:GetFusionCompByIndex(1)` sur l'item EXTÉRIEUR renvoie `nil`, donc
texte/police/couleur/taille et le dimensionnement doivent précéder `CreateCompoundClip`), puis
placé par un simple `MediaPool:AppendToTimeline` **sans** `SetStart`/`SetEnd` après coup — puisque
la longueur native du clip compound correspond déjà exactement à `duration_frames`, l'append
suffit et atterrit toujours après tout ce qui existe déjà sur la piste, sans risque d'écraser du
contenu existant (contrairement à `add_logo`/`add_lower_third` dont l'omission de plage écrase tout
sur la piste). Nouveau domaine dès le départ : `src/lua/endCard.ts` (réutilise `textExtrasLua`,
désormais exporté de `lua/titles.ts`) + `src/serverEndCard.ts` + `tests/toolsEndCard.test.ts`.

**Mesuré en direct (`bridge-smoke`, suite complète)** : `add_end_card` refuse sans confirm ; sur
`bridge-smoke` lui-même, loin du contenu déjà placé par `add_lower_third`, construit un titre
"Text+" sur une timeline jetable (`RLB_ec_scratch_<id>`), le compound sous `RLB End Card: ...`, la
timeline jetable disparaît (confirmée absente via `list_timelines`), le clip compound reste bien
dans le Media Pool (confirmé via `find_clip`) et l'item placé a exactement `duration_frames` de
longueur, posé juste après l'item `add_lower_third` sur V1 — aucun contenu existant écrasé. Suite
Node à 124 tests passés, 5 ignorés ; gate de bundle à 48 outils ; smoke complet : 91 checks, 0
échec.

**Hors périmètre à ce moment-là** : `add_fusion_transition` (keyframes/`BezierSpline`, non mesuré)
restait à construire.

## Phase 6 (add_fusion_transition) — bloqué par deux mesures en direct concordantes

Contrairement à tous les autres outils de la Phase 6, celui-ci n'a pas abouti : deux voies
distinctes ont été mesurées en direct sur `"New Project 1"`, et les deux se sont révélées
non fonctionnelles dans cet environnement (Resolve Free 21.2.2.9, hôte Scripts-menu) :

- **`TimelineItem:AddTransition(transitionOptions)`** — une vraie méthode documentée dans le
  `.pyi` (ajoutée au `README.md`/`CHANGELOG.md` de Blackmagic, ni connue ni anticipée par le plan)
  qui semblait être la voie naturelle. Mesurée : elle **renvoie systématiquement `nil`**, quels que
  soient les arguments — y compris l'exemple littéral du `.pyi` lui-même (`category="simple"`,
  `type="Cross Dissolve"`), y compris un appel sans argument du tout (`AddTransition()`), sur des
  clips still (`icon.png`, source à 1 image, donc sans marge) ET sur des clips réels extraits du
  milieu d'un asset multi-images (`"Timeline 1"`, 432 images, avec 50+ images de marge de chaque
  côté du point de montage) — ce qui élimine l'hypothèse d'un manque de « handles ». Testé aussi
  avec la page Edit explicitement ouverte (`resolve:OpenPage("edit")`) : même résultat. La méthode
  existe bien (`type(item.AddTransition) == "function"`), elle ne lève aucune erreur Lua (pas un
  `pcall` qui échoue, un vrai retour `nil` propre) — tout indique un refus métier silencieux
  (gating Free/Studio non confirmable sans licence Studio pour comparer, ou une restriction propre
  à l'automatisation scriptée) plutôt qu'un bug de script de ce côté-ci.
- **Keyframes Fusion par script** — trois idiomes distincts essayés sur un `Transform` ajouté à une
  composition Fusion vide (`Timeline:InsertFusionCompositionIntoTimeline`) : affectation indexée par
  image (`tool.Size[0] = 1.0; tool.Size[24] = 2.0`), défilement de `comp.CurrentTime` combiné à une
  affectation directe, et l'objet modificateur `comp:BezierSpline({ [0]=1.0, [25]=4.0 })` assigné à
  `tool.Size` (le `comp:BezierSpline` existe bien : `type(...) == "userdata"`, aucune erreur). Les
  trois ont été vérifiés par relecture (`tool:GetInput(...)`) ET, pour le troisième, par la preuve
  la plus forte possible : un titre `"Text+"` réel construit avec un `Transform` intercalé entre le
  `TextPlus` et le `MediaOut` (`transform.Input = text_tool.Output`, `media_out.Input =
  transform.Output`), animé de l'échelle 1.0 (image 0) à 4.0 (image 25), placé sur une timeline, et
  **deux vraies images capturées** (`ExportCurrentFrameAsStill`) à 2 et 24 images d'écart — les deux
  fichiers PNG se sont révélés **strictement identiques à l'œil**, aucun zoom. Conclusion mesurée,
  pas supposée : le script Lua de cet hôte peut construire des graphes de nœuds Fusion (confirmé
  depuis `add_title`) mais ne peut pas les animer dans le temps — ce qui confirme et étend la
  limite que le plan avait déjà anticipée pour la seule API de la page Edit (« l'API de la page Edit
  ne pose pas d'images clés ») : elle s'applique aussi au niveau Fusion accessible depuis ce
  bac à sable.

**Décision (utilisateur, 2026-12-21)** : les deux voies étant closes par des mesures concordantes
et non par une supposition, `add_fusion_transition` est abandonné plutôt que remplacé par un
succédané statique (un simple flash de couleur sans animation a été envisagé puis écarté comme trop
éloigné de l'intention du plan). La Phase 6 est donc considérée **complète** avec ses 6 outils
livrés (`add_title`, `add_logo`, `add_lower_third`, `add_intro_outro`, `apply_fusion_template`,
`add_end_card`) ; `add_fusion_transition` reste documenté ici comme bloqué, à reconsidérer
seulement si une édition Studio ou une version future de Resolve change l'un des deux constats
ci-dessus. Toute timeline/clip jetable créé pendant ces mesures a été nettoyé du vrai projet après
chaque sonde (`RLB_probe_*`/`RLB_probe_kf*`), confirmé par `list_timelines`/`list_media_pool_clips`.

## Phase 4 (make_vertical_variant) — `SmartReframe()` mesuré, refus net sur cette édition Free

Dernier outil restant de la Phase 4. Le plan prévoyait : « Duplique la timeline, passe en 9:16 et
applique le `Pan` par clip calculé par `[B] reframe_plan` » — une dépendance dure envers le futur
côté Python. Le `.pyi` révèle `TimelineItem:SmartReframe()` (suivi du sujet, recadrage natif Resolve)
et `Project:GetSmartReframeStatus()` (même forme asynchrone que `render_current_timeline`/
`get_render_status`), ainsi qu'une clé `TimelineSettings` déjà documentée mais jamais utilisée par cet
outil, `timelineInputResMismatchBehavior` (le `.pyi` exige de la positionner à `"scaleToCrop"` avant
d'appeler `SmartReframe()`). Ni l'un ni l'autre n'était anticipé par le plan ni par la mémoire du
projet, qui qualifiait `make_vertical_variant` de « bloqué sur `[B]` » — ce qui s'est révélé
prématuré : ces trois éléments sont purs côté Resolve/Lua (« [A] »), sans dépendance Python.

**Mesuré en direct sur `"New Project 1"`** : `item:SmartReframe()`, appelé après avoir positionné
`timelineInputResMismatchBehavior = "scaleToCrop"` sur une timeline jetable redimensionnée en
1080x1920, **renvoie `false` de façon nette et constante** — jamais une erreur Lua (`pcall` toujours
`ok`), mais un refus explicite, exactement comme `TimelineItem:AddTransition` (Phase 6 ci-dessus).
Testé sur deux types de clip différents (un item issu d'une timeline imbriquée en Media Pool, et une
image fixe `icon.png`) : dans les deux cas, `Project:GetSmartReframeStatus().JobStatus` reste
`"Inactive"` (aucun job ne démarre jamais) et les propriétés Transform de l'item (`Pan`/`Tilt`/
`ZoomX`/`ZoomY`) restent strictement à leurs valeurs par défaut après l'appel. `resolve:IsStudio()`
confirme que cette installation est bien l'édition Free — cohérent avec un verrouillage Studio de
cette fonctionnalité IA (comme Magic Mask, Speed Warp, etc., connues pour être Studio-only), bien
qu'aucune mention explicite de ce verrouillage ne figure dans le `.pyi`/`CHANGELOG.md`. Contrairement
à `add_fusion_transition`, une seule mesure a suffi ici car le signal (refus booléen net, constant
sur deux contenus très différents) est sans ambiguïté — pas besoin du test par rendu pixel qu'avait
demandé la Phase 6.

L'outil n'appelle donc jamais `SmartReframe()`. Il construit uniquement la partie non destructive déjà
voulue par le plan (« Duplique la timeline ») avec des mécanismes déjà mesurés ailleurs :
`Timeline:DuplicateTimeline` (déjà mesuré par `duplicate_timeline`), `Timeline:SetSettings` vers la
résolution verticale cible avec `timelineInputResMismatchBehavior="scaleToCrop"` (même appel que
`set_timeline_format`/`set_cinematic_crop`), puis `Scaling=Crop` (déjà mesuré par
`set_cinematic_crop`) sur chaque item vidéo du DUPLICATA pour un recadrage centré par défaut.
**Mesuré en direct** : `DuplicateTimeline` attribue à chaque item un `unique_id` entièrement nouveau,
jamais celui de la timeline source — donc l'outil rapporte chaque item placé (`track_index`,
`unique_id`, nom, bornes) pour que l'appelant affine ensuite le cadrage de n'importe quel clip avec
l'outil déjà existant `set_clip_properties` (`Pan`/`Tilt`/`ZoomX`/`ZoomY` par `unique_id`) — à la main,
ou depuis un futur calcul de recadrage, sans que cet outil n'invente une deuxième API de transform
redondante.

**Vrai bug trouvé uniquement par le smoke test en direct, jamais par les tests unitaires** (qui ne
font que vérifier le Lua généré par regex, jamais son exécution) : `DuplicateTimeline` peut rendre le
duplicata courant (même comportement `became_current` déjà documenté par `duplicate_timeline`) — sans
restauration explicite, la timeline courante de l'appelant changeait silencieusement sous ses pieds,
ce qui a fait échouer en cascade la vérification suivante (`bridge-smoke` n'était plus courante) et
l'étape `delete_timeline_items` du smoke juste après (elle cherchait des items sur une timeline qui
n'était plus courante). Corrigé en restaurant explicitement la timeline source comme courante avant
chaque retour de l'outil (`project:SetCurrentTimeline(tl)`), succès ou échec.

Nouveau domaine dès le départ, mais sans split complet comme les autres : `server.ts` avait encore de
la marge sous son propre plafond, donc seul le snippet Lua a reçu son propre fichier,
`src/lua/reframe.ts`, sans `server*.ts`/fichier de test dédiés.

**Mesuré en direct (`bridge-smoke`, suite complète)** : `make_vertical_variant` refuse sans confirm ;
avec confirm, duplique `bridge-smoke` (qui porte à ce moment un mélange réaliste de contenu : item
recadré, overlay, titre, logo, lower third, end card, et un générateur Solid Color) en
`bridge-smoke-vertical` à 1080x1920 ; 5 items recadrés avec succès, 2 échoués — les 2 échecs
correspondent au générateur Solid Color et à un autre item incompatible avec `SetProperties`,
cohérent avec la limite déjà mesurée par `set_cinematic_crop` (« un item générateur refuse
silencieusement cet appel ») ; `bridge-smoke` reste la timeline courante après l'appel (bug ci-dessus
corrigé) ; le duplicata est nettoyé en fin de run comme les autres timelines jetables. 49 outils ;
suite Node à 124 tests passés, 5 ignorés ; gate de bundle à 49 outils ; smoke complet : 93 checks,
0 échec.
