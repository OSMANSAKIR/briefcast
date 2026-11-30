<script setup lang="ts">
import { computed } from 'vue'
import { BRIEF_TEMPLATES } from '../lib/composer'
import { links } from '../lib/router'

const brief = defineModel<string>({ required: true })
const props = defineProps<{ locked: boolean; busy: boolean; hasCampaign: boolean }>()
defineEmits<{ submit: [] }>()

const runes = computed(() => [...brief.value].length)
const valid = computed(() => runes.value >= 1 && runes.value <= 4000)
</script>

<template>
  <section class="card stack" aria-labelledby="brief-h">
    <header>
      <h2 id="brief-h">Describe the campaign</h2>
    </header>
    <label class="field">
      Brief
      <span class="hint">Who should get it, what to say, and the tone. Any language; Claude replies in yours.</span>
      <textarea v-model="brief" rows="5" maxlength="4000" :readonly="locked" aria-describedby="brief-count" />
    </label>
    <p id="brief-count" class="muted num">{{ runes }} / 4000 characters</p>

    <div v-if="!locked">
      <p id="templates-h" class="muted" style="margin-bottom: 8px">Or start from a template</p>
      <ul class="templates" aria-labelledby="templates-h">
        <li v-for="tpl in BRIEF_TEMPLATES" :key="tpl.label">
          <button
            type="button"
            class="template"
            :aria-pressed="brief === tpl.text"
            :title="tpl.text"
            @click="brief = tpl.text"
          >
            <span class="template-goal">{{ tpl.goal }}</span>
            <span class="template-label">{{ tpl.label }}</span>
          </button>
        </li>
      </ul>
    </div>
    <p v-else class="muted">
      The brief is fixed once the campaign exists.
      <a :href="links.newFrom(brief)">Reuse this brief</a> in a new campaign to change it.
    </p>

    <div class="row">
      <button class="btn primary" type="button" :disabled="!valid || props.busy" @click="$emit('submit')">
        <span v-if="props.busy" class="spinner" aria-hidden="true" />
        {{ props.busy ? 'Finding audience…' : hasCampaign ? 'Find audience again' : 'Find audience' }}
      </button>
      <span v-if="props.busy" class="muted" role="status">Claude is turning the brief into an audience rule…</span>
    </div>
  </section>
</template>

<style scoped>
.templates {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
  gap: 8px;
}
.template {
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 10px 12px;
  text-align: left;
  font: inherit;
  color: inherit;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  cursor: pointer;
}
.template:hover {
  border-color: var(--accent);
}
.template[aria-pressed='true'] {
  border-color: var(--accent);
  box-shadow: inset 0 0 0 1px var(--accent);
}
.template-goal {
  font-size: 0.75rem;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  opacity: 0.7;
}
.template-label {
  font-weight: 600;
}
</style>
