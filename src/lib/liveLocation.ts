/**
 * One-time browser GPS capture helper for Walking Delivery live-location checks.
 * Never opens a continuous watchPosition stream — only calls getCurrentPosition on demand.
 */

export interface LiveGeoCoords {
  lat: number;
  lng: number;
  /** Epoch ms timestamp directly from the GeolocationPosition fix for server freshness validation */
  capturedAtMs: number;
}

export type LiveLocationFailureReason = 'unsupported' | 'denied' | 'timeout' | 'unavailable';

export type LiveLocationResult =
  | {
      ok: true;
      coords: LiveGeoCoords;
    }
  | {
      ok: false;
      reason: LiveLocationFailureReason;
      messageAr: string;
      messageEn: string;
    };

export function requestOneTimeLiveGps(): Promise<LiveLocationResult> {
  return new Promise((resolve) => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.geolocation ||
      typeof navigator.geolocation.getCurrentPosition !== 'function'
    ) {
      resolve({
        ok: false,
        reason: 'unsupported',
        messageAr:
          'المتصفح الحالي لا يدعم تحديد الموقع المباشر (GPS). تأكد من فتح الموقع عبر متصفح يدعم خدمات الموقع.',
        messageEn:
          'Your browser does not support live GPS location. Please use a browser with geolocation enabled.',
      });
      return;
    }

    try {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const lat = Number(pos.coords.latitude.toFixed(6));
          const lng = Number(pos.coords.longitude.toFixed(6));
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
            resolve({
              ok: false,
              reason: 'unavailable',
              messageAr:
                'تعذر قراءة إحداثيات موقعك الحالي. يرجى إعادة المحاولة في مكان مفتوح أو التحقق من إعدادات GPS.',
              messageEn:
                'Unable to read valid GPS coordinates. Please check location settings and try again.',
            });
            return;
          }
          const capturedAtMs =
            typeof pos.timestamp === 'number' && Number.isFinite(pos.timestamp) && pos.timestamp > 0
              ? Math.round(pos.timestamp)
              : Date.now();
          resolve({ ok: true, coords: { lat, lng, capturedAtMs } });
        },
        (err) => {
          if (err && err.code === 1) {
            resolve({
              ok: false,
              reason: 'denied',
              messageAr:
                'تم رفض إذن تحديد الموقع الحالي. يرجى السماح بصلاحية الموقع (GPS) لعرض أو قبول طلبات توصيل المشي القريبة منك بدقة.',
              messageEn:
                'Location permission was denied. Please allow GPS access to view or accept nearby Walking Delivery requests accurately.',
            });
            return;
          }
          if (err && err.code === 3) {
            resolve({
              ok: false,
              reason: 'timeout',
              messageAr:
                'انتهى وقت انتظار تحديد موقعك الحالي (GPS). يرجى التأكد من تفعيل الموقع وإعادة المحاولة.',
              messageEn:
                'Timed out while getting your live GPS location. Please ensure location services are enabled and retry.',
            });
            return;
          }
          resolve({
            ok: false,
            reason: 'unavailable',
            messageAr:
              'تعذر الوصول لموقعك الحالي (GPS) الآن. يرجى التحقق من إعدادات الموقع وإعادة المحاولة.',
            messageEn:
              'Could not determine your live GPS location right now. Please verify location settings and try again.',
          });
        },
        {
          enableHighAccuracy: true,
          timeout: 10_000,
          maximumAge: 0,
        }
      );
    } catch {
      resolve({
        ok: false,
        reason: 'unavailable',
        messageAr: 'حدث خطأ أثناء طلب موقعك الحالي (GPS). يرجى المحاولة مرة أخرى.',
        messageEn: 'An error occurred while requesting your live GPS location. Please try again.',
      });
    }
  });
}
