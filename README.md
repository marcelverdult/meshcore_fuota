<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="logo/logo-dark.png">
    <img src="logo/logo.png" width="420" alt="MeshCore FUOTA: Firmware Update Over the Air">
  </picture>
</p>

# MeshCore FUOTA

**Deutsch:** Firmware-Updates über LoRa für MeshCore-Repeater. Dieses Repository enthält die Beschreibung
des Field Proven Designs und die Anleitung zum Installieren, auf Deutsch und Englisch:
**https://meshcore-fuota.de/**

Stand: Basis MeshCore 1.19.0, im Testaufbau gemessen mit FakeTecs (nRF52840, S140 6.1.1), einem
SenseCAP P1 (S140 7.3.0) und einem RAK4631. Aktuell ist v1.19.0-fuota6. Neue Knoten
bekommen das Seed-Paket 1.19. Das erste Release v1.18.0-fuota5 vom 25. November 2026 ist veraltet, seine Knoten holen das Update per Funk.
Eine neue MeshCore-Version bekommt zuerst ein Basispaket zum Testen und, wenn sie stabil ist, das
Seed-Paket. Verlauf: Alpha 1 begann am 11. November 2026 (Pakete am 16. November 2026 zurückgezogen), Alpha 2 am
18. November 2026. Nichts davon ist in MeshCore eingereicht.
Der Quellcode bleibt geschlossen, die Gründe stehen auf der Seite Fragen. Rückmeldungen und Fragen sind als Issue willkommen.

**English:** Firmware updates over LoRa for MeshCore repeaters. This repository holds the description of the
field proven design and the install guide, in German and English:
**https://meshcore-fuota.de/**

Status: based on MeshCore 1.19.0, measured on the bench with FakeTecs (nRF52840, S140 6.1.1), one
SenseCAP P1 (S140 7.3.0) and one RAK4631. The current release is v1.19.0-fuota6. New nodes
get the seed package 1.19. The first release, v1.18.0-fuota5 of 25 November 2026, is outdated; its nodes fetch the update over the air.
A new MeshCore version gets a base package for testing first and, once it is stable, the seed package. History:
alpha 1 began on 11 November 2026 (packages withdrawn on 16 November 2026), alpha 2 on 18 November 2026. Nothing of it has
been submitted to MeshCore. The source code stays closed, the reasons are on the Questions page. Feedback and questions are welcome as an issue.

**Lizenz / License:** Text und Abbildungen / text and figures: [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/),
siehe / see `LICENSE`. Namensnennung / attribution: „MeshCore FUOTA, github.com/marcelverdult/meshcore_fuota“.
Ausgenommen ist das Logo (Ordner `logo/`): Es steht nicht unter CC BY 4.0. / The logo (folder `logo/`) is excluded: it is
not licensed under CC BY 4.0.
