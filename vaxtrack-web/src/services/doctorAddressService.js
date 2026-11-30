import {
  collection,
  deleteDoc,
  doc,
  runTransaction,
  serverTimestamp,
} from "firebase/firestore";
import { db } from "../firebase";
import {
  MAX_GEOFENCE_RADIUS_M,
  STORED_MIN_GEOFENCE_RADIUS_M,
  validateClinicLocation,
} from "./clinicLocation";
import {
  HOME_ADDRESS_ID,
  validateDoctorClinicDestination,
  validateDoctorHomeAddress,
} from "./doctorAddressModel";
import { UserMessageError } from "./userMessageError.js";
import { logSafeError } from "./liveDataErrors.js";
import { listenLive } from "./liveSnapshot.js";

const DOCTORS = "doctors";
const ADDRESSES = "deliveryAddresses";
const CLINICS = "clinics";
const AREAS = "areas";

function stableDocumentId(value, errorMessage) {
  const id = typeof value === "string" ? value.trim() : "";
  if (!id || id.includes("/")) throw new UserMessageError(errorMessage);
  return id;
}

/**
 * One doctor's address documents as destination rows. `home` is the one
 * private doorstep destination; every other current document id is a linked
 * clinic id. Path identity is assigned last so stored fields can never
 * redirect a later order.
 */
export function toDoctorAddressRows(doctorId, docs) {
  return docs
    .map(({ id, data }) => {
      const homeAddress = id === HOME_ADDRESS_ID && data.kind === HOME_ADDRESS_ID;
      const legacyIndependentAddress =
        !homeAddress &&
        typeof data.label === "string" &&
        typeof data.addressLine === "string";
      return {
        ...data,
        destinationType: homeAddress
          ? "home"
          : legacyIndependentAddress
            ? "legacy"
            : "clinic",
        homeAddress,
        legacyIndependentAddress,
        doctorId,
        clinicDocId: homeAddress || legacyIndependentAddress ? null : id,
        id,
      };
    })
    .sort((a, b) => {
      if (a.homeAddress !== b.homeAddress) return a.homeAddress ? -1 : 1;
      if (a.legacyIndependentAddress !== b.legacyIndependentAddress) {
        return a.legacyIndependentAddress ? 1 : -1;
      }
      if (Boolean(a.active) !== Boolean(b.active)) {
        return a.active ? -1 : 1;
      }
      return String(a.clinicDocId || a.id).localeCompare(
        String(b.clinicDocId || b.id)
      );
    });
}

/** Admin and Dispatcher only — Firestore rules deny every other role. */
export function subscribeDoctorAddresses(doctorId, callback, onError) {
  const stableDoctorId = stableDocumentId(
    doctorId,
    "That doctor could not be identified."
  );

  return listenLive(
    collection(db, DOCTORS, stableDoctorId, ADDRESSES),
    (snapshot) => {
      callback(
        toDoctorAddressRows(
          stableDoctorId,
          snapshot.docs.map((address) => ({ id: address.id, data: address.data() }))
        )
      );
    },
    (error) => {
      logSafeError("subscribeDoctorAddresses", error);
      if (onError) onError(error);
    }
  );
}

function validText(value, minimum) {
  return typeof value === "string" && value.trim().length >= minimum;
}

async function readActiveClinicRelationships(transaction, doctorId, clinicDocId) {
  const doctorRef = doc(db, DOCTORS, doctorId);
  const clinicRef = doc(db, CLINICS, clinicDocId);
  const [doctorSnapshot, clinicSnapshot] = await Promise.all([
    transaction.get(doctorRef),
    transaction.get(clinicRef),
  ]);

  if (!doctorSnapshot.exists() || doctorSnapshot.data().active !== true) {
    throw new UserMessageError("Destinations can only be saved for an active doctor.");
  }
  if (!clinicSnapshot.exists()) {
    throw new UserMessageError("Select an existing registered clinic.");
  }

  const clinic = clinicSnapshot.data();
  const locationCheck = validateClinicLocation(clinic, {
    minRadiusM: STORED_MIN_GEOFENCE_RADIUS_M,
  });
  const coordinatesStoredAsNumbers =
    Number.isFinite(clinic.latitude) && Number.isFinite(clinic.longitude);
  const radiusIsUsable =
    !Object.prototype.hasOwnProperty.call(clinic, "geofenceRadiusM") ||
    (Number.isInteger(clinic.geofenceRadiusM) &&
      clinic.geofenceRadiusM >= STORED_MIN_GEOFENCE_RADIUS_M &&
      clinic.geofenceRadiusM <= MAX_GEOFENCE_RADIUS_M);
  if (
    clinic.locationVerified !== true ||
    !locationCheck.ok ||
    !coordinatesStoredAsNumbers ||
    !radiusIsUsable ||
    !validText(clinic.name, 2) ||
    !validText(clinic.location, 5) ||
    !validText(clinic.area, 2)
  ) {
    throw new UserMessageError(
      "Select a registered clinic with a complete, verified location."
    );
  }

  const areaId = stableDocumentId(
    clinic.areaId,
    "That clinic must belong to an active area."
  );
  if (clinic.areaId !== areaId) {
    throw new UserMessageError("That clinic must belong to an active area.");
  }
  const areaRef = doc(db, AREAS, areaId);
  const areaSnapshot = await transaction.get(areaRef);
  if (
    !areaSnapshot.exists() ||
    areaSnapshot.data().active !== true ||
    String(areaSnapshot.data().name || "").trim() !==
      String(clinic.area || "").trim()
  ) {
    throw new UserMessageError("That clinic must belong to an active area.");
  }
}

async function readActiveHomeRelationships(transaction, doctorId, areaId) {
  const doctorRef = doc(db, DOCTORS, doctorId);
  const areaRef = doc(db, AREAS, areaId);
  const [doctorSnapshot, areaSnapshot] = await Promise.all([
    transaction.get(doctorRef),
    transaction.get(areaRef),
  ]);

  if (!doctorSnapshot.exists() || doctorSnapshot.data().active !== true) {
    throw new UserMessageError("Home addresses can only be saved for an active doctor.");
  }
  if (!areaSnapshot.exists() || areaSnapshot.data().active !== true) {
    throw new UserMessageError("Select an active area for this home address.");
  }

  const areaName = String(areaSnapshot.data().name || "").trim();
  if (!areaName) throw new UserMessageError("That area's name is unavailable.");
  return areaName;
}

export async function addDoctorAddress(doctorId, input) {
  const stableDoctorId = stableDocumentId(
    doctorId,
    "That doctor could not be identified."
  );
  const check = validateDoctorClinicDestination(input);
  if (!check.ok) {
    const error = new Error("Select a clinic destination before saving.");
    error.validationErrors = check.errors;
    throw error;
  }

  // The clinic document id is also the nested relationship id. This makes one
  // doctor-to-clinic destination unique without trusting a display name or a
  // duplicated stored identifier.
  const addressRef = doc(
    db,
    DOCTORS,
    stableDoctorId,
    ADDRESSES,
    check.value.clinicDocId
  );

  await runTransaction(db, async (transaction) => {
    const existingSnapshot = await transaction.get(addressRef);
    if (existingSnapshot.exists()) {
      throw new UserMessageError(
        "That clinic is already linked to this doctor. Reactivate it instead."
      );
    }

    await readActiveClinicRelationships(
      transaction,
      stableDoctorId,
      check.value.clinicDocId
    );

    transaction.set(addressRef, {
      active: true,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  });

  return addressRef;
}

export async function setDoctorAddressActive(doctorId, clinicDocId, active) {
  const stableDoctorId = stableDocumentId(
    doctorId,
    "That doctor could not be identified."
  );
  const stableClinicDocId = stableDocumentId(
    clinicDocId,
    "That clinic destination could not be identified."
  );
  if (stableClinicDocId === HOME_ADDRESS_ID) {
    throw new UserMessageError("Use the Home address controls for that destination.");
  }
  if (typeof active !== "boolean") {
    throw new UserMessageError("Clinic destination status must be active or inactive.");
  }

  const addressRef = doc(
    db,
    DOCTORS,
    stableDoctorId,
    ADDRESSES,
    stableClinicDocId
  );

  await runTransaction(db, async (transaction) => {
    const addressSnapshot = await transaction.get(addressRef);
    if (!addressSnapshot.exists()) {
      throw new UserMessageError("That clinic destination no longer exists.");
    }

    // Deactivation remains possible if the doctor, clinic, location or area is
    // later retired. Reactivation must re-check every live master record.
    if (active) {
      await readActiveClinicRelationships(
        transaction,
        stableDoctorId,
        stableClinicDocId
      );
    }

    transaction.update(addressRef, {
      active,
      updatedAt: serverTimestamp(),
    });
  });
}

/** Create or update the doctor's one reserved Home / doorstep destination. */
export async function saveDoctorHomeAddress(doctorId, input) {
  const stableDoctorId = stableDocumentId(
    doctorId,
    "That doctor could not be identified."
  );
  const check = validateDoctorHomeAddress(input);
  if (!check.ok) {
    const error = new Error("Check the home address before saving.");
    error.validationErrors = check.errors;
    throw error;
  }

  const homeRef = doc(
    db,
    DOCTORS,
    stableDoctorId,
    ADDRESSES,
    HOME_ADDRESS_ID
  );

  await runTransaction(db, async (transaction) => {
    const existingSnapshot = await transaction.get(homeRef);
    const existing = existingSnapshot.data();
    if (existingSnapshot.exists() && existing.kind !== HOME_ADDRESS_ID) {
      throw new UserMessageError("The reserved Home destination contains legacy data.");
    }

    const areaName = await readActiveHomeRelationships(
      transaction,
      stableDoctorId,
      check.value.areaId
    );
    const values = {
      kind: HOME_ADDRESS_ID,
      ...check.value,
      area: areaName,
    };

    if (existingSnapshot.exists()) {
      // The rules require a changed address field, so unchanged saves need no write.
      if (Object.entries(values).every(([key, value]) => existing[key] === value)) return;
      // Editing never changes the current Active/Inactive choice or createdAt.
      transaction.update(homeRef, { ...values, updatedAt: serverTimestamp() });
    } else {
      transaction.set(homeRef, {
        ...values,
        active: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  });

  return homeRef;
}

export async function setDoctorHomeAddressActive(doctorId, active) {
  const stableDoctorId = stableDocumentId(
    doctorId,
    "That doctor could not be identified."
  );
  if (typeof active !== "boolean") {
    throw new UserMessageError("Home address status must be active or inactive.");
  }

  const homeRef = doc(
    db,
    DOCTORS,
    stableDoctorId,
    ADDRESSES,
    HOME_ADDRESS_ID
  );

  await runTransaction(db, async (transaction) => {
    const homeSnapshot = await transaction.get(homeRef);
    if (
      !homeSnapshot.exists() ||
      homeSnapshot.data().kind !== HOME_ADDRESS_ID
    ) {
      throw new UserMessageError("That Home destination no longer exists.");
    }

    // Deactivation remains possible after master data is retired. A Home
    // destination must pass current validation before it can be reactivated.
    if (active) {
      const storedCheck = validateDoctorHomeAddress(homeSnapshot.data());
      if (!storedCheck.ok) {
        throw new UserMessageError(
          "Edit this Home address and add a valid map location before activating it."
        );
      }
      await readActiveHomeRelationships(
        transaction,
        stableDoctorId,
        storedCheck.value.areaId
      );
    }

    transaction.update(homeRef, {
      active,
      updatedAt: serverTimestamp(),
    });
  });
}

export async function removeLegacyDoctorAddress(doctorId, addressId) {
  const stableDoctorId = stableDocumentId(
    doctorId,
    "That doctor could not be identified."
  );
  const stableAddressId = stableDocumentId(
    addressId,
    "That legacy delivery address could not be identified."
  );
  if (stableAddressId === HOME_ADDRESS_ID) {
    throw new UserMessageError("The Home destination can be deactivated but not deleted.");
  }

  // Firestore rules permit this delete only for the retired standalone-address
  // schema. Valid doctor-to-clinic relationship documents remain immutable.
  return deleteDoc(
    doc(db, DOCTORS, stableDoctorId, ADDRESSES, stableAddressId)
  );
}
