import { memo, useEffect, useRef } from 'react';
import {
	createAudioContextWithSampleRateFallback,
	resolveAudioContextClass,
} from '@/components/voice-provider/audio-context';
import { useVoiceUsersByChannelId } from '@/features/server/hooks';
import { logVoice } from '@/helpers/browser-logger';
import { useVoiceRefs } from './hooks/use-voice-refs';

// Keep the audio element as the only output so deafen applies to boosted voices too.
const boostVoice = (audio: HTMLAudioElement, stream: MediaStream) => {
	const AudioContextClass = resolveAudioContextClass();
	if (!AudioContextClass) return;

	const ctx = createAudioContextWithSampleRateFallback({
		AudioContextClass,
		sampleRate: 48_000,
		onFallbackError: (error) => logVoice('Could not start voice boost, using direct playback', { error }),
	});
	if (!ctx) return;

	try {
		const source = ctx.createMediaStreamSource(stream);
		const gain = ctx.createGain();
		const output = ctx.createMediaStreamDestination();
		source.connect(gain).connect(output);

		// Chromium stops feeding a remote WebRTC track to Web Audio when its
		// last media element detaches. Keep the original playing silently.
		const input = new Audio();
		input.muted = true;
		input.autoplay = true;
		input.srcObject = stream;

		const syncOutput = () => {
			const next = ctx.state === 'running' ? output.stream : stream;
			if (audio.srcObject !== next) audio.srcObject = next;
		};
		ctx.onstatechange = syncOutput;
		syncOutput();
		if (ctx.state === 'suspended') {
			void ctx.resume().catch((error) => logVoice('Could not resume voice boost', { error }));
		}

		return {
			gain: gain.gain,
			destroy: () => {
				ctx.onstatechange = null;
				input.srcObject = null;
				source.disconnect();
				gain.disconnect();
				for (const track of output.stream.getTracks()) track.stop();
				void ctx.close();
			},
		};
	} catch (error) {
		void ctx.close();
		logVoice('Could not boost voice, using direct playback', { error });
	}
};

type TVoiceUserAudioStreamProps = {
	userId: number;
};

const VoiceUserAudioStream = memo(({ userId }: TVoiceUserAudioStreamProps) => {
	const { audioRef, audioStream, userPlaybackGain, soundMuted } = useVoiceRefs({ remoteId: userId });
	const gainRef = useRef<AudioParam | undefined>(undefined);
	const boosted = userPlaybackGain > 1;

	useEffect(() => {
		const audio = audioRef.current;
		if (!audio || !audioStream) return;

		const boost = boosted ? boostVoice(audio, audioStream) : undefined;
		if (!boost) audio.srcObject = audioStream;
		gainRef.current = boost?.gain;

		return () => {
			gainRef.current = undefined;
			boost?.destroy();
			audio.srcObject = null;
		};
	}, [audioRef, audioStream, boosted]);

	useEffect(() => {
		if (!audioRef.current || !audioStream) return;
		audioRef.current.volume = Math.min(1, userPlaybackGain);
		if (gainRef.current) gainRef.current.value = userPlaybackGain;
	}, [audioRef, audioStream, userPlaybackGain]);

	if (!audioStream) return null;
	return <audio ref={audioRef} muted={soundMuted} className="hidden" autoPlay data-user-id={userId} />;
});

type TVoiceAudioStreamsProps = {
	channelId: number;
};

const VoiceAudioStreams = memo(({ channelId }: TVoiceAudioStreamsProps) => {
	const voiceUsers = useVoiceUsersByChannelId(channelId);

	return (
		<>
			{voiceUsers.map((voiceUser) => (
				<VoiceUserAudioStream key={voiceUser.id} userId={voiceUser.id} />
			))}
		</>
	);
});

export { VoiceAudioStreams };
