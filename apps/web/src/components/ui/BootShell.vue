<!--
  The start-up outline, the same markup as the one in index.html (styles in public/boot.css), so the
  hand-over from the static page to the app is seamless while sign-in is checked.
-->
<template>
  <div>
    <div class="wb-boot" aria-busy="true" aria-label="Loading">
      <div class="wb-boot-side">
        <div class="wb-boot-brand"><img src="/favicon.svg" alt="" /></div>
        <div class="wb-boot-sk" style="width: 40%" />
        <div class="wb-boot-sk" style="width: 62%" />
        <div class="wb-boot-sk" style="width: 74%" />
        <div class="wb-boot-sk" style="width: 58%" />
        <div class="wb-boot-sk" style="width: 66%" />
        <div class="wb-boot-sk" style="width: 52%" />
      </div>
      <div class="wb-boot-main">
        <div class="wb-boot-sk" style="height: 26px; width: 320px; max-width: 70%" />
        <div class="wb-boot-sk" style="height: 14px; width: 440px; max-width: 90%; margin-top: 10px" />
        <div class="wb-boot-sk" style="height: 64px; border-radius: 12px; margin-top: 26px" />
        <div class="wb-boot-row">
          <div class="wb-boot-sk" style="height: 104px; border-radius: 12px" />
          <div class="wb-boot-sk" style="height: 104px; border-radius: 12px" />
          <div class="wb-boot-sk" style="height: 104px; border-radius: 12px" />
          <div class="wb-boot-sk" style="height: 104px; border-radius: 12px" />
        </div>
        <div class="wb-boot-sk" style="height: 240px; border-radius: 12px; margin-top: 20px" />
      </div>
    </div>
    <div class="wb-boot-logo" aria-busy="true" aria-label="Loading"><img src="/favicon.svg" alt="" /></div>
  </div>
</template>
