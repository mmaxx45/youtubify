<script setup lang="ts">
// Vibe dialog: start a Vibe, share its invite link, join via pasted link or see the participants.
import { computed, ref, watch } from "vue";
import { clearVibeError, joinVibe, kickGuest, leaveVibe, lockVibeLink, newVibeLink, startHostVibe, vibe, vibeInviteLink } from "../state/vibe";
import { toast } from "../state/toast";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

const emit = defineEmits<{ (e: "close"): void }>();

const joinInput = ref("");
// Set when a deep link brought the user here: joining waits for their click
const invited = ref(false);
const copied = ref(false);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

const link = computed(() => vibeInviteLink.value);
const isHost = computed(() => vibe.role === "host");

function start() {
  clearVibeError();
  void startHostVibe();
}

function submitJoin() {
  if (!joinInput.value.trim()) return;
  clearVibeError();
  if (joinVibe(joinInput.value)) {
    joinInput.value = "";
    invited.value = false;
  }
}

async function copyLink() {
  if (!link.value || vibe.linkLocked) return;
  try {
    await navigator.clipboard.writeText(link.value);
    copied.value = true;
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => (copied.value = false), 2000);
  } catch {
    toast("Link konnte nicht kopiert werden.");
  }
}

watch(
  () => vibe.invite,
  code => {
    if (!code) return;
    joinInput.value = code;
    invited.value = true;
    vibe.invite = "";
  },
  { immediate: true }
);

watch(joinInput, () => {
  if (vibe.error && vibe.role === null) clearVibeError();
});

function onClose() {
  emit("close");
}
</script>

<template>
  <Modal title="Vibe" :width="480" @close="onClose">
    <div class="body">
      <p v-if="vibe.error" class="banner error" role="alert">
        <Icon name="alert-circle" :size="16" />
        {{ vibe.error }}
      </p>
      <p v-if="vibe.notice" class="banner notice" role="status">
        <Icon name="alert-circle" :size="16" />
        {{ vibe.notice }}
      </p>

      <template v-if="vibe.role === null">
        <p v-if="invited" class="status">Du wurdest zu einem Vibe eingeladen.</p>
        <p class="intro">Hört zusammen Musik. Alle Teilnehmer sehen deinen Kontonamen. Deine IP-Adresse sieht nur der Host.</p>
        <button class="primary" @click="start">Vibe starten</button>
        <div class="divider"><span>oder</span></div>
        <form class="join" @submit.prevent="submitJoin">
          <label for="ytf-vibe-link">Link einfügen</label>
          <div class="join-row">
            <input id="ytf-vibe-link" v-model="joinInput" type="text" placeholder="https://youtubify.dev/vibe#… oder youtubify://vibe/…" spellcheck="false" />
            <button class="secondary" type="submit" :disabled="!joinInput.trim()">Beitreten</button>
          </div>
        </form>
      </template>

      <template v-else-if="isHost">
        <p v-if="vibe.phase === 'waiting'" class="status">Warte auf Gast…</p>
        <p v-else class="status">Du hostest diesen Vibe – dein Player gibt den Takt vor.</p>

        <label for="ytf-vibe-invite">Einladungslink</label>
        <div class="join-row">
          <input id="ytf-vibe-invite" :value="vibe.linkLocked ? 'Link gesperrt' : link" type="text" readonly spellcheck="false" :disabled="vibe.linkLocked" />
          <button class="secondary" type="button" :disabled="vibe.linkLocked" @click="copyLink">{{ copied ? "Kopiert" : "Link kopieren" }}</button>
        </div>

        <div class="participants">
          <label>Teilnehmer</label>
          <ul>
            <li v-for="(name, i) in vibe.participants" :key="`${name}-${i}`">
              <span class="ytf-ellipsis">{{ name }}</span>
              <button
                v-if="i > 0 && vibe.guests[i - 1]"
                class="remove"
                type="button"
                :aria-label="`${name} entfernen`"
                @click="kickGuest(vibe.guests[i - 1].id)"
              >
                Entfernen
              </button>
            </li>
          </ul>
        </div>

        <div class="actions">
          <button v-if="vibe.linkLocked" class="ghost" type="button" @click="newVibeLink">Neuer Link</button>
          <button v-else class="ghost" type="button" @click="lockVibeLink">Link sperren</button>
          <button class="danger" type="button" @click="leaveVibe">Vibe beenden</button>
        </div>
      </template>

      <template v-else-if="vibe.phase === 'connecting'">
        <p class="status">Verbinde mit dem Vibe…</p>
        <div class="actions">
          <button class="ghost" type="button" @click="leaveVibe">Abbrechen</button>
        </div>
      </template>

      <template v-else>
        <p class="status">Du folgst dem Host – deine Steuerung geht an den Host.</p>
        <div class="participants">
          <label>Teilnehmer</label>
          <ul>
            <li v-for="(name, i) in vibe.participants" :key="`${name}-${i}`">
              <span class="ytf-ellipsis">{{ name }}</span>
            </li>
          </ul>
        </div>
        <div class="actions">
          <button class="danger" type="button" @click="leaveVibe">Vibe verlassen</button>
        </div>
      </template>
    </div>
  </Modal>
</template>

<style scoped>
.body {
  padding: 0 24px 24px;
}

.banner {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 0 16px;
  padding: 10px 12px;
  border-radius: var(--radius-small);
  font-size: 14px;
  line-height: 1.4;
}

.banner.error {
  background: #e91429;
  color: #fff;
}

.banner.notice {
  background: var(--background-tinted-base);
  color: var(--text-base);
}

.intro {
  margin: 0 0 20px;
  color: var(--text-subdued);
  font-size: 14px;
  line-height: 1.5;
}

.status {
  margin: 0 0 16px;
  font-size: 16px;
}

label {
  display: block;
  margin-bottom: 8px;
  font-size: 13px;
  font-weight: 700;
}

.primary,
.secondary,
.ghost,
.danger {
  min-height: 44px;
  padding: 0 24px;
  border-radius: 9999px;
  font-size: 15px;
  font-weight: 700;
  white-space: nowrap;
  transition:
    transform 0.1s,
    background-color 0.1s;
}

.primary {
  width: 100%;
  background: var(--essential-bright-accent);
  color: #000;
}

.primary:hover {
  background: #3be477;
  transform: scale(1.02);
}

.secondary {
  background: #fff;
  color: #000;
}

.secondary:hover:not(:disabled) {
  transform: scale(1.04);
}

.secondary:disabled {
  opacity: 0.5;
  cursor: default;
}

.ghost {
  color: var(--text-base);
  border: 1px solid var(--text-subdued);
}

.ghost:hover {
  border-color: var(--text-base);
  transform: scale(1.04);
}

.danger {
  background: var(--essential-bright-accent);
  color: #000;
}

.danger:hover {
  background: #3be477;
  transform: scale(1.04);
}

.divider {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 20px 0;
  color: var(--text-subdued);
  font-size: 12px;
}

.divider::before,
.divider::after {
  content: "";
  flex: 1;
  height: 1px;
  background: var(--background-tinted-highlight);
}

.join-row {
  display: flex;
  gap: 8px;
}

.join-row input {
  flex: 1;
  min-width: 0;
  height: 44px;
  padding: 0 12px;
  border: 1px solid transparent;
  border-radius: var(--radius-small);
  outline: 0;
  background: hsla(0, 0%, 100%, 0.1);
  font-size: 13px;
}

.join-row input:focus {
  border-color: #535353;
  background: #3e3e3e;
}

.join-row input:disabled {
  opacity: 0.6;
}

.join-row input::placeholder {
  color: hsla(0, 0%, 100%, 0.5);
}

.participants {
  margin-top: 20px;
}

.participants ul {
  margin: 0;
  padding: 0;
  list-style: none;
  border-radius: var(--radius-small);
  background: hsla(0, 0%, 100%, 0.07);
}

.participants li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 40px;
  padding: 0 12px;
  font-size: 14px;
}

.participants li + li {
  border-top: 1px solid hsla(0, 0%, 100%, 0.08);
}

.remove {
  color: var(--text-subdued);
  font-size: 12px;
  font-weight: 700;
}

.remove:hover {
  color: var(--text-base);
  text-decoration: underline;
}

.actions {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 24px;
}
</style>
