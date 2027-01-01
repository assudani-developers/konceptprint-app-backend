// The one place for product photo and video rules. The app and the admin read these from the server
// (GET /api/workspace → limits), so a number is never typed twice.

/** Product photos are shown in a square box everywhere: cards, product page, client links and PDFs. */
export const PRODUCT_PHOTO = Object.freeze({
  px: 1200,
  maxCount: 12,
  label: '1200 × 1200 px, square',
});

export const PRODUCT_VIDEO = Object.freeze({
  maxCount: 2, // per product
  maxSeconds: 60,
  maxUploadMb: 200, // what may be sent from the phone; only the small copy is kept
  longSidePx: 1280, // 720p
  label: 'Up to 2 videos, 60 seconds and 200 MB each',
});

export const productLimits = () => ({ photo: PRODUCT_PHOTO, video: PRODUCT_VIDEO });
