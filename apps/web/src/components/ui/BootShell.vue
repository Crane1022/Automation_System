<!--
  The start-up screen, the same markup as the one in index.html (styles in public/boot.css), so the
  hand-over from the static page to the app is seamless while sign-in is checked.
-->
<template>
  <div class="wb-boot-logo" role="status" aria-busy="true" aria-label="Loading">
    <div class="wb-boot-mark"><span class="wb-boot-ring" /><img src="/favicon.svg" alt="" /></div>
    <div class="wb-boot-name">Widebed <span>Automation</span></div>
    <div class="wb-boot-text">Getting your workspace ready…</div>
    <div class="wb-boot-track"><span /></div>
  </div>
</template>
