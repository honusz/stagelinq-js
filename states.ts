type Color = string;
type QuickLoop = boolean; 
type Loop = {
    QuickLoop1: QuickLoop;
    QuickLoop2: QuickLoop;
    QuickLoop3: QuickLoop;
    QuickLoop4: QuickLoop;
    QuickLoop5: QuickLoop;
    QuickLoop6: QuickLoop;
    QuickLoop7: QuickLoop;
    QuickLoop8: QuickLoop;
}

type Track = {
    ArtistName: string;
    Bleep: boolean;
    CuePosition: number;
    CurrentBPM: string;
    CurrentKeyIndex: number;
    CurrentLoopInPosition: number;
    CurrentLoopOutPosition: number;
    CurrentLoopSizeInBeats: number;
    KeyLock: boolean;
    LoopEnableState: string;
    Loop: Loop;
    PlayPauseLEDState: boolean;
    SampleRate: number;
    SongAnalyzed: boolean;
    SongLoaded: boolean;
    SongName: string;
    SoundSwitchGUID: string;
    TrackBytes: number;
    TrackData: boolean;
    TrackLength: number;
    TrackName: string;
    TrackNetworkPath: string;
    TrackURI: string;
    TrackWasPlayed: boolean;
}

type Deck = {
    CurrentBPM: number;
    DeckIsMaster: boolean;
    ExternalMixerVolume: number;
    ExternalScratchWheelTouch: boolean;
    PadsView: string;
    Play: boolean;
    PlayState: boolean;
    PlayStatePath: string;  //verify
    RequestUnsetSyncLead: boolean;
    Speed: number;
    SpeedNeutral: boolean;
    SpeedOffsetDown: boolean;
    SpeedOffsetUp: boolean;
    SpeedRange: string;
    SpeedState: number;
    SyncMode: string;
    SyncPlayState: boolean;  //verify
    Track: Track;
}

