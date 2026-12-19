import { getLocalStorageItemAsJSON, LocalStorageKey, setLocalStorageItemAsJSON } from '@/helpers/storage';

type TVolumeKey = string;

type TVolumeSettings = Record<TVolumeKey, number>;

type TVolumeSettingsUpdatedDetail = {
	key: TVolumeKey;
	volume: number;
};

const MASTER_OUTPUT_VOLUME_KEY = 'master-output';
const MAX_VOICE_VOLUME = 200;
const OWN_MIC_VOLUME_KEY = 'own-mic';
const VOLUME_SETTINGS_UPDATED_EVENT = 'sharkord:volume-settings-updated';

const loadVolumesFromStorage = (): TVolumeSettings => {
	try {
		return getLocalStorageItemAsJSON<TVolumeSettings>(LocalStorageKey.VOLUME_SETTINGS) ?? {};
	} catch {
		return {};
	}
};

const saveVolumesToStorage = (volumes: TVolumeSettings) => {
	try {
		setLocalStorageItemAsJSON(LocalStorageKey.VOLUME_SETTINGS, volumes);
	} catch {
		// ignore
	}
};

const dispatchVolumeSettingsUpdated = (detail: TVolumeSettingsUpdatedDetail) => {
	if (typeof window === 'undefined') {
		return;
	}

	window.dispatchEvent(new CustomEvent<TVolumeSettingsUpdatedDetail>(VOLUME_SETTINGS_UPDATED_EVENT, { detail }));
};

const getStoredVolume = (key: TVolumeKey): number => {
	return loadVolumesFromStorage()[key] ?? 100;
};

// HTML media elements accept 0-1. Only remote voices support additional gain.
const toPlaybackVolume = (volume: number, masterOutputVolume: number): number => {
	return Math.min(1, Math.max(0, (volume * masterOutputVolume) / 10000));
};

const toVoicePlaybackGain = (volume: number, masterOutputVolume: number): number => {
	return (Math.min(MAX_VOICE_VOLUME, Math.max(0, volume)) / 100) * toPlaybackVolume(100, masterOutputVolume);
};

export type { TVolumeKey, TVolumeSettings, TVolumeSettingsUpdatedDetail };
export {
	dispatchVolumeSettingsUpdated,
	getStoredVolume,
	loadVolumesFromStorage,
	MASTER_OUTPUT_VOLUME_KEY,
	MAX_VOICE_VOLUME,
	OWN_MIC_VOLUME_KEY,
	saveVolumesToStorage,
	toPlaybackVolume,
	toVoicePlaybackGain,
	VOLUME_SETTINGS_UPDATED_EVENT,
};
