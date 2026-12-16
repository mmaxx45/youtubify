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
  // A leftover invite would otherwise reappear as the main action once this Vibe ends
  invited.value = false;
  joinInput.value = "";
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
    toast("Couldn't copy the link");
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
        <template v-if="invited">
          <p class="status">You've been invited to a Vibe.</p>
          <p class="intro">Listen to music together. Everyone in the Vibe sees your account name. Only the host sees your IP address.</p>
          <button class="primary" type="button" autofocus @click="submitJoin">Join Vibe</button>
          <div class="divider"><span>or</span></div>
          <button class="ghost full" type="button" @click="start">Start your own Vibe</button>
          <button class="link" type="button" @click="invited = false">Use a different link</button>
        </template>
        <template v-else>
          <p class="intro">Listen to music together. Everyone in the Vibe sees your account name. Only the host sees your IP address.</p>
          <button class="primary" @click="start">Start a Vibe</button>
          <div class="divider"><span>or</span></div>
          <form class="join" @submit.prevent="submitJoin">
            <label for="ytf-vibe-link">Paste an invite link</label>
            <div class="join-row">
              <input id="ytf-vibe-link" v-model="joinInput" type="text" placeholder="https://youtubify.dev/vibe#… or youtubify://vibe/…" spellcheck="false" />
              <button class="secondary" type="submit" :disabled="!joinInput.trim()">Join</button>
            </div>
          </form>
        </template>
      </template>

      <template v-else-if="isHost">
        <p v-if="vibe.phase === 'waiting'" class="status">Waiting for guests…</p>
        <p v-else class="status">You're hosting this Vibe – your player sets the pace.</p>

        <label for="ytf-vibe-invite">Invite link</label>
        <div class="join-row">
          <input id="ytf-vibe-invite" :value="vibe.linkLocked ? 'Link locked' : link" type="text" readonly spellcheck="false" :disabled="vibe.linkLocked" />
          <button class="secondary" type="button" :disabled="vibe.linkLocked" @click="copyLink">{{ copied ? "Copied" : "Copy link" }}</button>
        </div>

        <div class="participants">
          <label>Participants</label>
          <ul>
            <li v-for="(name, i) in vibe.participants" :key="`${name}-${i}`">
              <span class="ytf-ellipsis">{{ name }}</span>
              <button v-if="i > 0 && vibe.guests[i - 1]" class="remove" type="button" :aria-label="`Remove ${name}`" @click="kickGuest(vibe.guests[i - 1].id)">
                Remove
              </button>
            </li>
          </ul>
        </div>

        <div class="actions">
          <button v-if="vibe.linkLocked" class="ghost" type="button" @click="newVibeLink">New link</button>
          <button v-else class="ghost" type="button" @click="lockVibeLink">Lock link</button>
          <button class="danger" type="button" @click="leaveVibe">End Vibe</button>
        </div>
      </template>

      <template v-else-if="vibe.phase === 'connecting'">
        <p class="status">Connecting to the Vibe…</p>
        <div class="actions">
          <button class="ghost" type="button" @click="leaveVibe">Cancel</button>
        </div>
      </template>

      <template v-else>
        <p class="status">You're following the host – your controls go to the host.</p>
        <div class="participants">
          <label>Participants</label>
          <ul>
            <li v-for="(name, i) in vibe.participants" :key="`${name}-${i}`">
              <span class="ytf-ellipsis">{{ name }}</span>
            </li>
          </ul>
        </div>
        <div class="actions">
          <button class="danger" type="button" @click="leaveVibe">Leave Vibe</button>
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

.full {
  width: 100%;
}

.link {
  display: block;
  margin: 12px auto 0;
  background: none;
  border: 0;
  cursor: pointer;
  color: var(--text-subdued);
  font-size: 13px;
  text-decoration: underline;
}

.link:hover {
  color: #fff;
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
