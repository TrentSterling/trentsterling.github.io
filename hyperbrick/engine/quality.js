// Presentation-only presets. Canonical resolution, world size and material
// ownership are identical in every profile. FPS labels are targets, not claims.
export const QUALITY_PRESETS=Object.freeze({
  potato:Object.freeze({height:'540',shadows:false,ao:false,target:'30–60 FPS on integrated graphics'}),
  standard:Object.freeze({height:'720',shadows:true,ao:true,target:'60 FPS on a gaming PC'}),
  overdrive:Object.freeze({height:'1080',shadows:true,ao:true,target:'120–144 FPS on RTX-class hardware'})
});
