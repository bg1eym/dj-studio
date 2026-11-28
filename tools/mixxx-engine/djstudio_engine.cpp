// DJ Studio 声音引擎（djstudio-engine）：只用 Mixxx 2.5.6 里打碟要用的部分——
//   deck / EngineBuffer（播放、变速、同步）、EngineMixer（推子、crossfader、主输出、电平）、
//   EQ 与快速效果（滤波）、效果单元（Echo / Reverb）、MidiController + 脚本引擎（跑 DJStudio.js）、
//   解码（SoundSourceProxy，Mac 上是 CoreAudio）。
// 没有界面、曲库、皮肤、广播、黑胶控制、HID，也不带测试框架。Mixxx 的核心是静态库，用不到的代码不会进程序。
//
// 四种用法：
//   djstudio-engine                 演出：stdin / stdout 与 Python 通信（djstudio/engine/link.py 的 EngineLink），
//                                   协议与 sim/fake_mixxx.mjs 相同：十六进制 = 原始 MIDI；'#' 开头 = 控制命令 / 回复（JSON）。
//                                   声音经 PortAudio 输出到系统默认输出设备，引擎按声卡的时钟走（和 Mixxx 一样）。
//                                   DJSTUDIO_V5=1：四 Deck 原生调度（曲谱 v5）。不加载 DJStudio.js，不用 AutoDJ；
//                                   「#」命令里 v5.* 交给 djs5/engine5.hpp 的调度器，「@」开头 = 它发的回执 / 事件 / 状态。
//                                   协议见 docs/ENGINE5.md，和独立模拟器 djs5/sim5.cpp 相同。
//   djstudio-engine --probe <文件>  打印 JSON：时长、采样率、声道、码率、标签
//   djstudio-engine --decode <文件> <输出> <采样率>
//                                   解码成单声道 float32（小端）写到输出文件，按给定采样率重采样（分析用）。
//                                   输出第 i 点 = 播放时曲目的第 i 帧（解码器起点不是 0 时前面补静音，见 decodeFile）；
//                                   stdout 打印 JSON：响度（LUFS，按立体声）和采样峰值
//   djstudio-engine --render <文件> <输出> <秒数> [起点秒]
//                                   离线渲染：deck 1 原速播放，主输出下混成单声道 float32（44100 Hz）。
//                                   对时测试用：和 --decode 的结果逐点比，确认分析看到的就是播放出来的
//
// 环境变量：DJSTUDIO_MAPPING = DJStudio.midi.xml 路径；DJSTUDIO_SYSTEM_MAPPINGS = 放 common-controller-scripts.js
// 的目录（默认：程序旁边的 res/controllers）；DJSTUDIO_SPEED = 引擎相对墙钟的倍速（默认 1；不是 1 时没有声音）；
// DJSTUDIO_AUDIO = 0 时不出声（测试 / 预演）；DJSTUDIO_AUDIO_FAKE = <路径.wav> 时用按真实时钟取数据的假声卡
// （测试实时节奏，取到的声音写成 WAV）。
//
// 不是 Mixxx 的地方（明确列出）：
// - [AutoDJ],enabled / skip_next 由本文件里移植的 AutoDJProcessor 逻辑处理（toggleAutoDJ / P1LOADED /
//   skipNext / 队首删除），装载走真正的 Deck::slotLoadTrack；不模拟 AutoDJ 的自动淡化。
// - 没有 PlayerManager，所以「空 deck 上 eject 装回上一首」的逻辑不可用（Deck 构造时 PlayerManager 为空）。
// - 声音输出是这里直接开的 PortAudio 输出流（Mixxx 的 SoundManager 也是 PortAudio）。和 Mixxx 一样，
//   引擎在声卡回调里处理（每次 512 帧）；主线程只跑脚本、定时器和命令。

#include <portaudio.h>
#ifdef __APPLE__
#include <CoreAudio/CoreAudio.h>
#include <CoreFoundation/CoreFoundation.h>
#include <pthread.h>
#include <pthread/qos.h>
#endif

#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMutex>
#include <QTemporaryDir>
#include <QThread>
#include <Reverb.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <mutex>
#include <cstdio>
#include <cstdlib>
#include <deque>
#include <functional>
#include <iostream>
#include <map>
#include <numeric>
#include <string>
#include <thread>
#include <unistd.h>
#include <vector>

#include "control/control.h"
#include "control/controlindicatortimer.h"
#include "control/controlobject.h"
#include "control/controlpushbutton.h"
#include "controllers/legacycontrollermappingfilehandler.h"
#include "controllers/midi/legacymidicontrollermapping.h"
#include "controllers/midi/midicontroller.h"
#include "effects/backends/effectsbackendmanager.h"
#include "effects/effectchain.h"
#include "effects/effectslot.h"
#include "effects/effectsmanager.h"
#include "engine/channels/enginedeck.h"
#include "effects/backends/builtin/lvmixeqbase.h"
#include "encoder/encodercallback.h"
#include "encoder/encodermp3.h"
#include "encoder/encodermp3settings.h"
#include "engine/cachingreader/cachingreader.h"
#include "engine/cachingreader/cachingreaderworker.h"
#include "engine/enginebuffer.h"
#include "engine/readaheadmanager.h"
#include "engine/filters/enginefilterbessel4.h"
#include "engine/enginemixer.h"
#include "mixer/deck.h"
#include "mixer/playerinfo.h"
#include "mixxxapplication.h"
#include "preferences/usersettings.h"
#include "sources/audiosourcestereoproxy.h"
#include "sources/soundsourceproxy.h"
#include "track/beats.h"
#include "track/replaygain.h"
#include "track/track.h"
#include "track/trackmetadata.h"
#include "util/logging.h"
#include "util/samplebuffer.h"
#include "util/time.h"

#include "djs5/engine5.hpp"

namespace {

constexpr int kSampleRate = 44100;
constexpr double kPi = 3.14159265358979323846;
constexpr int kBufferSamples = 1024; // 每次处理 512 帧（立体声），和 Mixxx 自己的测试一样
constexpr int kBufferFrames = kBufferSamples / 2;
constexpr int kNumDecks = 4; // v4 的谱只用 deck 1、2（AutoDJ 装载）；v5 的四 Deck 调度用全部四个
constexpr int kV4Decks = 2;  // v4 的命令 / 状态里报几台

std::FILE* gOut = stdout;

// 往外写（给 Python 的那条管道）不在调用的线程里做。Python 那边一慢（被系统压到后台、机器忙），管道写满，写的人就被堵住——
// 以前堵的是引擎的主线程：控制步做不了，声卡线程只好自己补，一块算一次「晚了」（实测：服务端停 6 秒 = 晚 341 次），
// 装载曲目这些主线程的活也跟着停。现在排进队列，由一个专门的线程写：
// - 状态帧（一秒二十条，只有最新的有用）还没写出去就又来了新的：换掉旧的，不排队（dropped 数换掉了几条）；
// - 别的（命令的回复、回执、事件）一条不丢，按顺序写。
// 队列和写线程不析构（进程是 _Exit 结束的）；结束之前调 drainOut() 把排着的写完。
class OutQueue {
  public:
    void push(std::string line, bool status = false) {
        {
            std::lock_guard<std::mutex> lock(m_mx);
            if (!m_started) {
                m_started = true;
                std::thread([this] { run(); }).detach();
            }
            if (status && m_statusAt >= m_base) { // 上一条状态还排着：换成新的
                m_q[static_cast<size_t>(m_statusAt - m_base)] = std::move(line);
                ++m_dropped;
            } else {
                if (status) {
                    m_statusAt = m_base + static_cast<long long>(m_q.size());
                }
                m_q.push_back(std::move(line));
                m_backlogMax = std::max(m_backlogMax, m_q.size());
            }
        }
        m_cv.notify_one();
    }
    // 等排着的都写出去（最多 ms 毫秒：对面不读了就不等了）
    void drain(int ms) {
        std::unique_lock<std::mutex> lock(m_mx);
        m_idle.wait_for(lock, std::chrono::milliseconds(ms), [this] { return m_q.empty() && !m_writing; });
    }
    // 读一次清一次：换掉了几条状态、队列最长排到过几条
    void stats(long long* dropped, long long* backlog) {
        std::lock_guard<std::mutex> lock(m_mx);
        *dropped = m_dropped;
        *backlog = static_cast<long long>(m_backlogMax);
        m_dropped = 0;
        m_backlogMax = m_q.size();
    }

  private:
    void run() {
        std::unique_lock<std::mutex> lock(m_mx);
        for (;;) {
            m_cv.wait(lock, [this] { return !m_q.empty(); });
            std::string line = std::move(m_q.front());
            m_q.pop_front();
            ++m_base;
            m_writing = true;
            lock.unlock();
            std::fputs(line.c_str(), gOut);
            std::fputc('\n', gOut);
            std::fflush(gOut);
            lock.lock();
            m_writing = false;
            if (m_q.empty()) {
                m_idle.notify_all();
            }
        }
    }
    std::mutex m_mx;
    std::condition_variable m_cv, m_idle;
    std::deque<std::string> m_q;
    long long m_base = 0;      // 队首是第几条（从进程开始数）
    long long m_statusAt = -1; // 排着的那条状态是第几条（< m_base = 已经写出去了）
    long long m_dropped = 0;
    size_t m_backlogMax = 0;
    bool m_started = false, m_writing = false;
};
OutQueue& outQueue() {
    static OutQueue* q = new OutQueue;
    return *q;
}

void emitLine(const std::string& s) {
    outQueue().push(s);
}
// 状态帧：只有最新的有用，对面读得慢的时候不排队
void emitStatus(const std::string& s) {
    outQueue().push(s, true);
}
void drainOut() {
    outQueue().drain(2000);
    std::fflush(gOut);
}

std::string toHex(const QByteArray& b) {
    return b.toHex().toStdString();
}

class EngineController : public MidiController {
  public:
    EngineController()
            : MidiController(QStringLiteral("DJStudioEngine")) {
    }
    void sendShortMsg(unsigned char status, unsigned char byte1, unsigned char byte2) override {
        QByteArray b;
        b.append(static_cast<char>(status));
        b.append(static_cast<char>(byte1));
        b.append(static_cast<char>(byte2));
        out(b);
    }
    void sendBytes(const QByteArray& data) override {
        out(data);
    }
    bool isPolling() const override {
        return false;
    }
    int open() override {
        return 0;
    }
    int close() override {
        return 0;
    }
    bool start() {
        startEngine();
        return applyMapping();
    }
    void feed(const QByteArray& b) {
        if (b.isEmpty()) {
            return;
        }
        if (static_cast<unsigned char>(b.at(0)) == 0xF0) {
            receive(b, mixxx::Time::elapsed());
        } else if (b.size() == 3) {
            receivedShortMessage(static_cast<unsigned char>(b.at(0)),
                    static_cast<unsigned char>(b.at(1)),
                    static_cast<unsigned char>(b.at(2)),
                    mixxx::Time::elapsed());
        }
    }
    bool frozen = false;
    std::deque<QByteArray> loopback; // IAC 回环：Mixxx 发出的消息会回到自己的输入

  private:
    void out(const QByteArray& b) {
        if (frozen) {
            return;
        }
        emitLine(toHex(b));
        loopback.push_back(b);
    }
};

// 声音输出：系统默认输出设备，每次回调固定 512 帧。和 Mixxx 的 SoundManager 一样，引擎就在声卡回调里处理
// （render），主线程只管脚本、定时器和命令——主线程偶尔卡一下也不会断音。
// 跟着系统走：系统的默认输出换了（插耳机、连 AirPods、在菜单栏换输出），主线程查到后关掉重开到新的默认设备。
// PortAudio 只在 Pa_Initialize 时列一次设备、记一次默认设备，所以重开时 Pa_Terminate + Pa_Initialize。
class AudioOut {
  public:
    using Render = std::function<void(float*)>; // 写 kBufferSamples 个交错立体声采样

    // fakePath 不空：不开声卡，用一个按真实时钟取数据的「假声卡」线程，把取到的声音写成 WAV（测试实时节奏用）
    bool open(Render render, const QString& fakePath = QString()) {
        m_render = std::move(render);
        if (!fakePath.isEmpty()) {
            return openFake(fakePath);
        }
#ifdef __APPLE__
        // 命令行程序没有跑 CFRunLoop：让 CoreAudio 用自己的线程处理通知，默认设备换了这里才查得到新的
        CFRunLoopRef runLoop = nullptr;
        const AudioObjectPropertyAddress rl{kAudioHardwarePropertyRunLoop, kAudioObjectPropertyScopeGlobal, 0};
        AudioObjectSetPropertyData(kAudioObjectSystemObject, &rl, 0, nullptr, sizeof(runLoop), &runLoop);
#endif
        m_follow = true;
        return openDevice();
    }

    // 主线程定时调（每 0.5 秒查一次）：系统默认输出换了就重开到新的设备。force = 不管换没换都重开（测试用）。
    // 重开要零点几秒：这段时间引擎不处理（两个 deck 一起停这么一下，彼此还是对齐的）。返回 true = 重开过。
    bool followDefault(bool force = false) {
        if (!m_follow) {
            return false;
        }
        const auto now = std::chrono::steady_clock::now();
        if (!force && now - m_lastCheck < std::chrono::milliseconds(500)) {
            return false;
        }
        m_lastCheck = now;
        const quint32 id = systemDefaultOutput();
        if (!force && (id == 0 || id == m_systemDevice)) {
            return false;
        }
        const QString before = m_device;
        closeDevice();
        const bool ok = openDevice();
        m_switches++;
        if (ok) {
            std::fprintf(stderr, "声音输出跟着系统换了：「%s」→「%s」\n", before.toUtf8().constData(), m_device.toUtf8().constData());
        } else {
            std::fprintf(stderr, "声音输出换设备没成功：%s\n", m_error.toUtf8().constData());
        }
        return true;
    }

  private:
    // 系统现在的默认输出设备（CoreAudio 的设备号；拿不到 = 0）
    static quint32 systemDefaultOutput() {
#ifdef __APPLE__
        const AudioObjectPropertyAddress a{kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal, 0};
        AudioDeviceID id = 0;
        UInt32 size = sizeof(id);
        if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, nullptr, &size, &id) != noErr) {
            return 0;
        }
        return static_cast<quint32>(id);
#else
        return 0;
#endif
    }
    void closeDevice() {
        if (m_stream) {
            Pa_StopStream(m_stream); // 等正在跑的回调做完
            Pa_CloseStream(m_stream);
            m_stream = nullptr;
        }
        if (m_initialized) {
            Pa_Terminate();
            m_initialized = false;
        }
    }
    bool openDevice() {
        m_error.clear();
        m_systemDevice = systemDefaultOutput();
        if (Pa_Initialize() != paNoError) {
            m_error = QStringLiteral("PortAudio 初始化失败");
            return false;
        }
        m_initialized = true;
        const PaDeviceIndex dev = Pa_GetDefaultOutputDevice();
        if (dev == paNoDevice) {
            m_error = QStringLiteral("没有声音输出设备");
            return false;
        }
        PaStreamParameters out{};
        out.device = dev;
        out.channelCount = 2;
        out.sampleFormat = paFloat32;
        out.suggestedLatency = Pa_GetDeviceInfo(dev)->defaultLowOutputLatency;
        PaError e = Pa_OpenStream(&m_stream, nullptr, &out, kSampleRate, kBufferFrames, paNoFlag,
                &AudioOut::callback, this);
        if (e != paNoError) {
            m_error = QString::fromUtf8(Pa_GetErrorText(e));
            m_stream = nullptr;
            return false;
        }
        m_device = QString::fromUtf8(Pa_GetDeviceInfo(dev)->name);
        m_deviceRate = Pa_GetDeviceInfo(dev)->defaultSampleRate;
        if (Pa_StartStream(m_stream) != paNoError) {
            m_error = QStringLiteral("声音输出启动失败");
            Pa_CloseStream(m_stream);
            m_stream = nullptr;
            return false;
        }
        m_latencyMs = Pa_GetStreamInfo(m_stream)->outputLatency * 1000.0;
        return true;
    }

  public:
    void close() {
        m_follow = false;
        if (m_fake.joinable()) {
            m_fakeStop = true;
            m_fake.join();
        }
        closeDevice();
    }
    bool active() const {
        return m_stream != nullptr || m_fake.joinable();
    }
    QJsonObject info() const {
        QJsonObject o;
        o["on"] = active();
        o["device"] = m_device;
        o["latency_ms"] = m_latencyMs + kBufferFrames * 1000.0 / kSampleRate;
        o["underruns"] = static_cast<qint64>(m_underruns.load()); // 声卡报告的断音次数
        o["played_ms"] = static_cast<double>(m_played.load()) * 1000.0 / kSampleRate; // 声卡已经取走的
        o["rate"] = kSampleRate;           // 引擎输出的采样率
        o["started_ms"] = static_cast<double>(m_startedMs.load()); // 声卡第一次取数据的墙钟（Unix 毫秒；对时检查用）
        o["switches"] = m_switches; // 跟着系统换过几次输出设备
        if (m_deviceRate > 0) {
            o["device_rate"] = m_deviceRate; // 设备本身的采样率（不同时由系统转换）
        }
        if (!m_error.isEmpty()) {
            o["error"] = m_error;
        }
        return o;
    }
    QString m_error;

  private:
    static int callback(const void*, void* output, unsigned long frames, const PaStreamCallbackTimeInfo*,
            PaStreamCallbackFlags flags, void* user) {
        auto* self = static_cast<AudioOut*>(user);
        if (self->m_startedMs.load() == 0) {
            self->m_startedMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                    std::chrono::system_clock::now().time_since_epoch())
                                        .count();
        }
        if (flags & paOutputUnderflow) {
            self->m_underruns++;
        }
        // PortAudio 按约定每次要 512 帧；万一不是（某些驱动 / 采样率转换），也按 512 帧一块渲染，余下的留到下次
        auto* o = static_cast<float*>(output);
        unsigned long done = 0;
        while (done < frames) {
            if (self->m_carryPos >= kBufferFrames) {
                self->m_render(self->m_carry.data());
                self->m_carryPos = 0;
            }
            const unsigned long n = std::min<unsigned long>(frames - done, kBufferFrames - self->m_carryPos);
            std::copy_n(self->m_carry.data() + self->m_carryPos * 2, n * 2, o + done * 2);
            self->m_carryPos += static_cast<int>(n);
            done += n;
        }
        self->m_played += static_cast<qint64>(frames);
        return paContinue;
    }
    bool openFake(const QString& path) {
        auto* f = new QFile(path);
        if (!f->open(QIODevice::WriteOnly)) {
            m_error = QStringLiteral("写不了 ") + path;
            delete f;
            return false;
        }
        m_device = QStringLiteral("fake");
        m_fake = std::thread([this, f] {
            const quint32 sr = kSampleRate;
            f->write(QByteArray(44, '\0'));
            std::vector<float> buf(kBufferSamples);
            std::vector<qint16> pcm(kBufferSamples);
            qint64 frames = 0;
            const auto t0 = std::chrono::steady_clock::now();
            while (!m_fakeStop) {
                std::this_thread::sleep_until(t0 + std::chrono::microseconds((frames + kBufferFrames) * 1000000 / sr));
                callback(nullptr, buf.data(), kBufferFrames, nullptr, 0, this);
                for (int i = 0; i < kBufferSamples; ++i) {
                    pcm[i] = static_cast<qint16>(std::max(-1.0f, std::min(1.0f, buf[i])) * 32767.0f);
                }
                f->write(reinterpret_cast<const char*>(pcm.data()), kBufferSamples * 2);
                frames += kBufferFrames;
            }
            // WAV 头（16 位立体声）
            const quint32 data = static_cast<quint32>(frames * 4);
            QByteArray h;
            auto u32 = [&h](quint32 v) { h.append(reinterpret_cast<const char*>(&v), 4); };
            auto u16 = [&h](quint16 v) { h.append(reinterpret_cast<const char*>(&v), 2); };
            h.append("RIFF");
            u32(36 + data);
            h.append("WAVEfmt ");
            u32(16);
            u16(1);
            u16(2);
            u32(sr);
            u32(sr * 4);
            u16(4);
            u16(16);
            h.append("data");
            u32(data);
            f->seek(0);
            f->write(h);
            f->close();
            delete f;
        });
        return true;
    }
    Render m_render;
    std::vector<float> m_carry = std::vector<float>(kBufferSamples);
    int m_carryPos = kBufferFrames;
    PaStream* m_stream = nullptr;
    bool m_initialized = false;
    bool m_follow = false; // 开的是真声卡：跟着系统默认输出走
    quint32 m_systemDevice = 0; // 开的时候系统的默认输出（CoreAudio 设备号）
    int m_switches = 0;
    std::chrono::steady_clock::time_point m_lastCheck{};
    QString m_device;
    double m_latencyMs = 0;
    double m_deviceRate = 0;
    std::atomic<qint64> m_underruns{0};
    std::atomic<qint64> m_played{0};
    std::atomic<qint64> m_startedMs{0};
    std::thread m_fake;
    std::atomic<bool> m_fakeStop{false};
};

struct LibTrack {
    QString id;
    TrackPointer track;
};

// EngineMixer 的主输出 / 监听默认是关着的（真 Mixxx 里由 SoundManager 按声卡配置打开）
class OutputEngineMixer : public EngineMixer {
  public:
    using EngineMixer::EngineMixer;
    void enableOutputs() {
        m_pMainEnabled->forceSet(1);
        m_pHeadphoneEnabled->forceSet(1);
        m_pBoothEnabled->forceSet(1);
    }
};

const QString kMainGroup = QStringLiteral("[Master]");

} // namespace

// 读盘跟不上（cache miss）：deck 要的那段音频读盘线程还没读好，Mixxx 就放这一块静音（readaheadmanager.cpp:93-100），
// 恢复时打一条调试日志「ReadAheadManager: continue after number cache misses」（readaheadmanager.cpp:107-109）。
// 录音（不出声、倍速）时引擎可能比读盘线程快：打开这条日志并数它，录完报告——有就说明录音里有缺口，要放慢重录。
// 要看得到这条日志，起引擎的一方要给 QT_LOGGING_RULES="*.debug=false;default.debug=true"（只放开 default 分类，
// 即 Mixxx 的 qDebug()）：Qt 在第一次建日志分类时读这个环境变量，Mixxx 的静态 Logger 在 main 之前就建了，在这里改来不及
std::atomic<int> g_cacheMisses{0};

// 拿 Mixxx 的三个私有成员（EngineBuffer 里读盘的 CachingReader、管读到哪的 ReadAheadManager；CachingReader 里的读盘线程），
// 不改 Mixxx 的源码：显式实例化模板时编译器不做访问检查（C++ 标准 [temp.spec]），所以成员指针可以这样带出来。
// 只用它们的公开接口（CachingReader::read / hintAndMaybeWake、ReadAheadManager::getPlaypos、EngineWorker::workReady / wakeIfReady）。
template <typename Tag, typename Tag::type M>
struct PrivateAccess {
    friend typename Tag::type privateMember(Tag) {
        return M;
    }
};
struct EngineBufferReader {
    typedef CachingReader* EngineBuffer::*type;
    friend type privateMember(EngineBufferReader);
};
struct EngineBufferReadAhead {
    typedef ReadAheadManager* EngineBuffer::*type;
    friend type privateMember(EngineBufferReadAhead);
};
struct CachingReaderWorkerOf {
    typedef CachingReaderWorker CachingReader::*type;
    friend type privateMember(CachingReaderWorkerOf);
};
template struct PrivateAccess<EngineBufferReader, &EngineBuffer::m_pReader>;
template struct PrivateAccess<EngineBufferReadAhead, &EngineBuffer::m_pReadAheadManager>;
template struct PrivateAccess<CachingReaderWorkerOf, &CachingReader::m_worker>;
QtMessageHandler g_prevMessageHandler = nullptr;
void countingMessageHandler(QtMsgType type, const QMessageLogContext& ctx, const QString& msg) {
    if (msg.contains(QLatin1String("cache misses"))) {
        g_cacheMisses.fetch_add(1);
        return;
    }
    if (type == QtDebugMsg) {
        return; // 别的调试信息照旧不打
    }
    if (g_prevMessageHandler) {
        g_prevMessageHandler(type, ctx, msg);
    }
}

// 录 MP3：Mixxx 自己的 MP3 编码器（EncoderMp3，录音功能用的那个）把编好的数据交给回调，这里写进文件
class FileEncoderCallback : public EncoderCallback {
  public:
    explicit FileEncoderCallback(QFile* f)
            : m_f(f) {
    }
    void write(const unsigned char* header, const unsigned char* body, int headerLen, int bodyLen) override {
        if (header && headerLen > 0) {
            m_f->write(reinterpret_cast<const char*>(header), headerLen);
        }
        if (body && bodyLen > 0) {
            m_f->write(reinterpret_cast<const char*>(body), bodyLen);
        }
    }
    int tell() override {
        return static_cast<int>(m_f->pos());
    }
    void seek(int pos) override {
        m_f->seek(pos);
    }
    int filelen() override {
        return static_cast<int>(m_f->size());
    }

  private:
    QFile* m_f;
};

// v5 的 Reverb 实例：Mixxx 的板式混响（lib/reverb 的 MixxxPlateX2，Mixxx 自己的 Reverb 效果用的就是它，
// reverbeffect.cpp:83-128），每个实例一份自己的状态。输出只有效果声（Mixxx 的效果链再把干声加回去，
// engineeffectchain.cpp:234-262；v5 里干声由通道自己出）
class PlateReverb : public djs5::Reverb {
  public:
    explicit PlateReverb(int sampleRate) {
        m_plate.init(static_cast<float>(sampleRate));
    }
    void reset() override {
        m_plate.activate();
    }
    void process(const float* in, float* out, int frames, float decay, float bandwidth, float damping, float send,
            float sendPrev) override {
        m_plate.processBuffer(in, out, static_cast<uint>(frames * 2), bandwidth, decay, damping, send, sendPrev);
    }

  private:
    MixxxPlateX2 m_plate;
};

// ------------------------------------------------------------ 引擎（四个 deck + 混音器 + 效果 + 控制器）

class Engine : public djs5::Backend {
  public:
    explicit Engine(UserSettingsPointer config)
            : m_pConfig(config) {
        // 与 Mixxx 自己的 BaseSignalPathTest（src/test/signalpathtest.h）同样的搭法，只要两个 deck
        m_pControlIndicatorTimer = std::make_unique<mixxx::ControlIndicatorTimer>();
        m_pChannelHandleFactory = std::make_shared<ChannelHandleFactory>();
        m_pNumDecks = std::make_unique<ControlObject>(ConfigKey(QStringLiteral("[App]"), QStringLiteral("num_decks")));
        m_pNumSamplers = std::make_unique<ControlObject>(
                ConfigKey(QStringLiteral("[App]"), QStringLiteral("num_samplers")));
        m_pNumPreviewDecks = std::make_unique<ControlObject>(
                ConfigKey(QStringLiteral("[App]"), QStringLiteral("num_preview_decks")));
        m_pEffectsManager = new EffectsManager(m_pConfig, m_pChannelHandleFactory);
        // EQ 分频点（低 / 高）：真 Mixxx 启动时建偏好设置（mixxxmainwindow.cpp:294），混音台页 slotUpdate
        // （dlgprefmixer.cpp:162）在没配置时设成默认的 250 Hz / 2500 Hz（setDefaultShelves，dlgprefmixer.cpp:441-450），
        // 经滑块写进这两个控件（dlgprefmixer.cpp:601、618）。这里没有偏好设置对话框：不设的话它们停在控件的默认值
        // 11020 Hz（effectsmanager.cpp:29-30，0..22040 的中点）——LOW 旋钮把 11 kHz 以下全切掉，MID / HIGH 只动 11 kHz 附近
        // （旋钮转了听不出来，LOW 一跳整首都变）。EQ 效果每块音频按这两个控件取分频点（biquadfullkilleqeffect.cpp:149-150）
        ControlObject::set(ConfigKey(QStringLiteral("[Mixer Profile]"), QStringLiteral("LoEQFrequency")), 250.0);
        ControlObject::set(ConfigKey(QStringLiteral("[Mixer Profile]"), QStringLiteral("HiEQFrequency")), 2500.0);
        m_pEngineMixer = new OutputEngineMixer(m_pConfig, kMainGroup, m_pEffectsManager, m_pChannelHandleFactory, false);
        m_pEngineMixer->enableOutputs();
        for (int n = 1; n <= kNumDecks; ++n) {
            const QString group = QString("[Channel%1]").arg(n);
            Deck* d = new Deck(nullptr, m_pConfig, m_pEngineMixer, m_pEffectsManager, EngineChannel::CENTER,
                    m_pEngineMixer->registerChannelGroup(group));
            m_decks[n] = d;
            ControlObject::set(ConfigKey(group, "main_mix"), 1.0);
            ControlObject::set(ConfigKey(group, "rate_dir"), 1.0);
            ControlObject::set(ConfigKey(group, "rateRange"), 0.08);
            m_pNumDecks->set(m_pNumDecks->get() + 1);
        }
        ControlObject::set(ConfigKey(kMainGroup, "enabled"), 1.0);
        // 每首的增益（把响度统一到同一个目标，像 Mixxx 的 ReplayGain、Prime 的 Auto Gain）走 Mixxx 自己的 ReplayGain：
        // 装载时 [ChannelN],replaygain = 曲目的 ReplayGain（basetrackplayer.cpp:883），EnginePregain 乘上它
        // （enginepregain.cpp:68-119）。Mixxx 里这三个值来自偏好设置；没给增益的曲目按原样（不像 Mixxx 默认 -6 dB）
        ControlObject::set(ConfigKey("[ReplayGain]", "ReplayGainEnabled"), 1.0);
        ControlObject::set(ConfigKey("[ReplayGain]", "ReplayGainBoost"), 1.0);
        ControlObject::set(ConfigKey("[ReplayGain]", "DefaultBoost"), 1.0);
        // 电平表（dBFS）：deck 推子前（增益、EQ、滤波之后，和 DJ 混音台一样）和主输出。Mixxx 自己的 vu_meter 是对数刻度、
        // 封顶 1，响的曲子一直顶满，看不出差几个 dB
        const char* groups[kNumDecks + 1] = {"[Channel1]", "[Channel2]", "[Channel3]", "[Channel4]", "[Main]"};
        for (int i = 0; i <= kNumDecks; ++i) {
            m_meters[i].level = std::make_unique<ControlObject>(ConfigKey(groups[i], "djs_level"));
            m_meters[i].peak = std::make_unique<ControlObject>(ConfigKey(groups[i], "djs_peak"));
            m_meters[i].level->set(-90.0);
            m_meters[i].peak->set(-90.0);
        }
        m_metersFlag = std::make_unique<ControlObject>(ConfigKey("[DJStudio]", "meters"));
        m_metersFlag->set(1.0);
        // 引擎时钟（录音用）：不出声、倍速跑时 DJStudio.js 的 tick 和计时按引擎处理到的时间走，不按墙钟——
        // 20 倍速时墙钟 20ms 一次的 tick 等于音乐里 400ms 一次，EQ 的切点会落不到拍上。clock_mode = 1 时脚本改看这两个控件
        m_clockMode = std::make_unique<ControlObject>(ConfigKey("[DJStudio]", "clock_mode"));
        m_clockMs = std::make_unique<ControlObject>(ConfigKey("[DJStudio]", "clock_ms"));
        m_tick = std::make_unique<ControlObject>(ConfigKey("[DJStudio]", "tick"));
        PlayerInfo::create();
        // EQ 与快速效果链（真 Mixxx 里由 PlayerManager::addDeckInner 注册），以及标准效果单元
        for (int n = 1; n <= kNumDecks; ++n) {
            m_pEffectsManager->addDeck(ChannelHandleAndGroup(
                    m_decks[n]->getEngineDeck()->getHandle(), QString("[Channel%1]").arg(n)));
        }
        m_pEffectsManager->setup();
        // 效果单元 1 = Echo、2 = Reverb（DJStudio.js 的 FX_UNIT）。真 Mixxx 里效果单元的内容来自用户的 effects.xml，
        // 没有这个文件时效果单元是空的（effectsmanager.cpp:201-217 readEffectsXml 只装 xml 里有的链），
        // 所以这里照 README 要求用户在 Mixxx 里做的设置装好：每个单元的第一个槽，参数用效果自己的默认值。
        const auto pBackends = m_pEffectsManager->getBackendManager();
        // meta：Echo 0.708 → send = Mixxx 自己的默认值 -3 dB（拉满会叠到削波）；Reverb 1.0 → send 满（默认 0 = 没有湿声）
        struct UnitFx {
            int unit;
            const char* id;
            double meta;
        };
        const UnitFx kUnits[] = {{0, "org.mixxx.effects.echo", 0.708}, {1, "org.mixxx.effects.reverb", 1.0}};
        for (const auto& [unit, id, meta] : kUnits) {
            const auto pChain = m_pEffectsManager->getStandardEffectChain(unit);
            const auto pManifest = pBackends->getManifest(QString::fromLatin1(id), EffectBackendType::BuiltIn);
            if (pChain && pManifest) {
                pChain->getEffectSlot(0)->loadEffectWithDefaults(pManifest);
                // 装上的槽位默认是关的（enabled = 0）；两个效果的 send_amount 都跟 meta 旋钮联动，meta 默认 0 = 没有湿声
                // （echoeffect.cpp:77-85、reverbeffect.cpp:58-67）。槽位打开、meta 按上面设，湿声多少由效果单元的 mix 决定
                const QString slot = QString("[EffectRack1_EffectUnit%1_Effect1]").arg(unit + 1);
                ControlObject::set(ConfigKey(slot, "enabled"), 1.0);
                ControlObject::set(ConfigKey(slot, "meta"), meta);
            } else {
                std::fprintf(stderr, "效果单元 %d 没装上 %s\n", unit + 1, id);
            }
        }
        // 效果单元归零：Mixxx 默认让单元 N 对 Deck N 开着（standardeffectchain.cpp:18-28），mix 也不是 0。
        // DJStudio.js 启动时也会这样归零；这里先做，没跑脚本时（--render）声音也不被效果改动
        for (int unit = 1; unit <= 4; ++unit) {
            const QString g = QString("[EffectRack1_EffectUnit%1]").arg(unit);
            ControlObject::set(ConfigKey(g, "mix"), 0.0);
            for (int n = 1; n <= kNumDecks; ++n) {
                ControlObject::set(ConfigKey(g, QString("group_[Channel%1]_enable").arg(n)), 0.0);
            }
        }

        m_autoDJEnabled = std::make_unique<ControlPushButton>(ConfigKey("[AutoDJ]", "enabled"));
        m_autoDJEnabled->setButtonMode(ControlPushButton::TOGGLE);
        m_autoDJEnabled->connectValueChangeRequest(m_autoDJEnabled.get(), [this](double v) {
            m_pending.push_back([this, v] { toggleAutoDJ(v > 0); });
        });
        m_skipNext = std::make_unique<ControlPushButton>(ConfigKey("[AutoDJ]", "skip_next"));
        QObject::connect(m_skipNext.get(), &ControlObject::valueChanged, m_skipNext.get(), [this](double v) {
            if (v > 0) {
                m_pending.push_back([this] { skipNext(); });
            }
        });
        m_crossfader = ControlObject::getControl(ConfigKey(kMainGroup, "crossfader"));
    }

    int run(const QByteArray& mappingPath, const QDir& systemMappings, double speed, bool wantAudio) {
        // Mixxx 总会先加载系统映射目录里的 common-controller-scripts.js
        // （legacycontrollermappingfilehandler.cpp:233 REQUIRED_SCRIPT_FILE）
        auto pMapping = LegacyControllerMappingFileHandler::loadMapping(
                QFileInfo(QString::fromLocal8Bit(mappingPath)), systemMappings);
        if (!pMapping) {
            std::fprintf(stderr, "映射加载失败：%s\n", mappingPath.constData());
            return 2;
        }
        // 引擎时钟：DJSTUDIO_CLOCK=engine 且不出声时（录音）。要在脚本 init 之前设好，脚本 init 时读它
        m_clocked = qEnvironmentVariable("DJSTUDIO_CLOCK") == QLatin1String("engine") && !(wantAudio && speed == 1.0);
        m_clockMode->set(m_clocked ? 1.0 : 0.0);
        if (m_clocked) {
            g_prevMessageHandler = qInstallMessageHandler(countingMessageHandler);
        }
        m_ctrl = std::make_unique<EngineController>();
        m_ctrl->setMapping(pMapping);
        if (!m_ctrl->start()) {
            std::fprintf(stderr, "脚本初始化失败\n");
            return 3;
        }
        const QString fake = qEnvironmentVariable("DJSTUDIO_AUDIO_FAKE");
        // 出声时引擎在声卡回调线程里处理（同 Mixxx）；冻结（测试里模拟卡顿）时输出静音
        const auto render = [this](float* out) {
            if (m_frozen) {
                std::fill(out, out + kBufferSamples, 0.0f);
                return;
            }
            m_pEngineMixer->process(kBufferSamples);
            updateMeters();
            const CSAMPLE* p = m_pEngineMixer->getMainBuffer();
            std::copy(p, p + kBufferSamples, out);
            m_engineFrames += kBufferFrames;
        };
        if (wantAudio && speed == 1.0 && !m_audio.open(render, fake)) {
            std::fprintf(stderr, "没有声音：%s\n", m_audio.m_error.toUtf8().constData());
        }

        // stdin 读线程
        QMutex inLock;
        std::deque<std::string> inbox;
        std::atomic<bool> eof{false};
        std::thread reader([&] {
            std::string line;
            while (std::getline(std::cin, line)) {
                QMutexLocker lock(&inLock);
                inbox.push_back(line);
            }
            eof = true;
        });
        reader.detach();

        qint64 t0 = mixxx::Time::elapsed().toIntegerMillis();
        bool hadAudio = m_audio.active();
        while (!m_quit && !eof) {
            m_audio.followDefault(); // 系统换了输出（插耳机 / 连 AirPods）就跟过去
            if (hadAudio && !m_audio.active()) {
                // 声卡没了（换设备没成功）：改按墙钟走，从现在的位置接着走，不一下子追上之前的时间
                t0 = mixxx::Time::elapsed().toIntegerMillis() - static_cast<qint64>(engineMs() / speed);
            }
            hadAudio = m_audio.active();
            std::deque<std::string> lines;
            {
                QMutexLocker lock(&inLock);
                lines.swap(inbox);
            }
            for (auto& line : lines) {
                if (line.empty()) {
                    continue;
                }
                if (line[0] == '#') {
                    command(QJsonDocument::fromJson(QByteArray::fromStdString(line.substr(1))).object());
                    continue;
                }
                emitLine(line); // IAC 回环：发送者自己也收到
                if (!m_frozen) {
                    m_ctrl->feed(QByteArray::fromHex(QByteArray::fromStdString(line)));
                }
            }
            if (!m_frozen) {
                if (m_audio.active()) {
                    autodjPositionTick(); // 引擎在声卡线程里走；AutoDJ 在主线程跟着看（同 Mixxx 的 AutoDJProcessor）
                } else {
                    // 不出声：按倍速推进，直到引擎时间追上墙钟
                    const double wall = static_cast<double>(mixxx::Time::elapsed().toIntegerMillis() - t0);
                    int n = 0;
                    while (engineMs() < wall * speed && n < 64) {
                        processOne();
                        ++n;
                    }
                }
                service();
            }
            QThread::msleep(2);
        }
        stopRecord();
        m_audio.close();
        return 0;
    }

  private:
    // EQ 群延迟（帧）：Mixxx 默认 EQ（Biquad Full Kill）的 LV-mix 那一路，EQ 居中时干声也走一条延迟线，
    // 长度 = 低分频点上 Bessel4 低通的整数群延迟（lvmixeqbase.h:57-68、101-104；那里的 × 2 是立体声交错的采样数）。
    // 250 Hz、44.1 kHz 时 59 帧（1.34 ms）：听到的比 deck 报告的位置晚这么多（真 Mixxx 也一样；两个 deck 一样晚，对拍不受影响）。
    // 以前分频点错在 11020 Hz 时是 1 帧（对时检查里一直看到的「晚 1 帧」就是它）。按 Mixxx 同一个函数算
    int eqDelayFrames() const {
        const double lo = ControlObject::get(ConfigKey(QStringLiteral("[Mixer Profile]"), QStringLiteral("LoEQFrequency")));
        EngineFilterBessel4Low f(mixxx::audio::SampleRate(kSampleRate), lo);
        return f.setFrequencyCornersForIntDelay(lo / kSampleRate, LVMixEQEffectGroupStateConstants::kMaxDelay);
    }
    QJsonObject audioInfo() const {
        QJsonObject o = m_audio.info();
        o["eq_delay_ms"] = eqDelayFrames() * 1000.0 / kSampleRate;
        return o;
    }
    double engineMs() const {
        return static_cast<double>(m_engineFrames) * 1000.0 / kSampleRate;
    }
    // 主输出：v5 是调度器自己混的那一块，其余是 Mixxx 的主输出
    const CSAMPLE* outBuffer() const {
        return m_v5 ? m_out5.data() : m_pEngineMixer->getMainBuffer();
    }
    void processOne() {
        m_pEngineMixer->process(kBufferSamples);
        updateMeters();
        recordBuffer();
        m_engineFrames += kBufferFrames;
        autodjPositionTick();
        if (m_clocked) {
            // 引擎时钟：每处理满 20ms（脚本的 TICK_MS）给脚本一个 tick，并把脚本、AutoDJ 的事当场处理掉——
            // 和原速出声时一样，每一块音频之前旋钮都已经是那一刻该在的位置
            m_clockMs->set(engineMs());
            if (engineMs() >= m_nextTickMs) {
                m_nextTickMs = engineMs() + kClockTickMs;
                m_tick->set(m_tick->get() + 1.0);
                service();
            }
        }
    }
    // 主线程上的杂事：AutoDJ 的请求、Qt 事件（脚本的定时器和控件连接）、脚本发给自己的回环消息
    void service() {
        auto pending = std::move(m_pending);
        m_pending.clear();
        for (auto& f : pending) {
            f();
        }
        QCoreApplication::processEvents();
        while (!m_ctrl->loopback.empty()) {
            QByteArray b = m_ctrl->loopback.front();
            m_ctrl->loopback.pop_front();
            m_ctrl->feed(b);
        }
    }

    // 每处理一块（512 帧）更新一次：RMS 按 300 ms 积分（VU 表的速度），峰值每秒落 20 dB；单位 dBFS
    void updateMeters() {
        const double dt = static_cast<double>(kBufferFrames) / kSampleRate;
        const double a = 1.0 - std::exp(-dt / 0.3);
        const double fall = std::pow(10.0, -dt); // -20 dB/s
        for (int i = 0; i <= kNumDecks; ++i) {
            const CSAMPLE* p = nullptr;
            if (i < kNumDecks) {
                // 停着的 deck 不处理，它的缓冲区里是上一次的内容：当静音
                if (co(i + 1, "play") > 0) {
                    p = m_pEngineMixer->getChannelBuffer(QString("[Channel%1]").arg(i + 1));
                }
            } else {
                p = outBuffer();
            }
            double sum = 0.0, mx = 0.0;
            if (p) {
                for (int k = 0; k < kBufferSamples; ++k) {
                    sum += static_cast<double>(p[k]) * p[k];
                    mx = std::max(mx, static_cast<double>(std::fabs(p[k])));
                }
            }
            LevelMeter& m = m_meters[i];
            m.ms += (sum / kBufferSamples - m.ms) * a;
            m.pk = std::max(mx, m.pk * fall);
            m.level->set(m.ms > 1e-9 ? 10.0 * std::log10(m.ms) : -90.0);
            m.peak->set(m.pk > 3e-5 ? 20.0 * std::log10(m.pk) : -90.0);
        }
    }

    // ------------------------------------------------------------ AutoDJ（autodjprocessor.cpp 移植）

    Deck* deckN(int n) {
        return m_decks[n];
    }
    double co(int n, const char* key) {
        return ControlObject::get(ConfigKey(QString("[Channel%1]").arg(n), key));
    }
    bool playing(int n) {
        return co(n, "play") > 0;
    }
    int leftDeck() {
        for (int n = 1; n <= 2; ++n) {
            if (co(n, "orientation") == 0) {
                return n;
            }
        }
        return 0;
    }
    int rightDeck() {
        for (int n = 1; n <= 2; ++n) {
            if (co(n, "orientation") == 2) {
                return n;
            }
        }
        return 0;
    }
    QString loadedId(int n) {
        TrackPointer t = deckN(n)->getLoadedTrack();
        if (!t) {
            return {};
        }
        for (const auto& [id, lt] : m_lib) {
            if (lt.track == t) {
                return id;
            }
        }
        return {};
    }
    bool removeLoadedTop(int n) {
        QString id = loadedId(n);
        if (id.isEmpty() || m_queue.empty() || m_queue.front() != id) {
            return false;
        }
        m_queue.pop_front();
        return true;
    }
    void scheduleLoad(int n, const QString& id, bool play) {
        auto it = m_lib.find(id);
        if (it == m_lib.end()) {
            return;
        }
        deckN(n)->slotLoadTrack(it->second.track, play);
        m_loadLog.push_back({static_cast<qint64>(engineMs()), n, id});
    }
    bool loadNextFromQueue(int n, bool play) {
        if (m_queue.empty()) {
            toggleAutoDJ(false);
            if (!playing(n)) {
                ControlObject::set(ConfigKey(QString("[Channel%1]").arg(n), "eject"), 1);
            }
            return false;
        }
        scheduleLoad(n, m_queue.front(), play);
        return true;
    }
    void toggleAutoDJ(bool enable) {
        if (!enable) {
            m_adj = "DISABLED";
            m_autoDJEnabled->setAndConfirm(0);
            return;
        }
        int L = leftDeck(), R = rightDeck();
        if (!L || !R) {
            return;
        }
        bool lp = playing(L), rp = playing(R);
        if (lp && rp) {
            return;
        }
        if (lp) {
            removeLoadedTop(L);
        } else if (rp) {
            removeLoadedTop(R);
        } else if (co(L, "playposition") < 0.66 && removeLoadedTop(L)) {
            ControlObject::set(ConfigKey(QString("[Channel%1]").arg(L), "play"), 1);
            lp = true;
        } else if (co(R, "playposition") < 0.66 && removeLoadedTop(R)) {
            ControlObject::set(ConfigKey(QString("[Channel%1]").arg(R), "play"), 1);
            rp = true;
        }
        if (m_queue.empty()) {
            m_autoDJEnabled->setAndConfirm(0);
            return;
        }
        m_autoDJEnabled->setAndConfirm(1);
        if (!lp && !rp) {
            m_adj = "P1LOADED";
            m_crossfader->set(-1);
            scheduleLoad(L, m_queue.front(), true);
        } else {
            m_adj = "IDLE";
            if (lp) {
                scheduleLoad(R, m_queue.front(), false);
                m_crossfader->set(-1);
            } else {
                scheduleLoad(L, m_queue.front(), false);
                m_crossfader->set(1);
            }
        }
    }
    void autodjPositionTick() {
        if (m_adj != "P1LOADED") {
            return;
        }
        int L = leftDeck(), R = rightDeck();
        if (!L || !R) {
            return;
        }
        if (playing(L) || playing(R)) {
            m_adj = "IDLE";
            if (!playing(R)) {
                removeLoadedTop(L);
                loadNextFromQueue(R, false);
            }
        }
    }
    void skipNext() {
        if (m_adj == "DISABLED") {
            return;
        }
        int L = leftDeck(), R = rightDeck();
        if (!L || !R) {
            toggleAutoDJ(false);
            return;
        }
        if (!playing(L)) {
            removeLoadedTop(L);
            loadNextFromQueue(L, false);
        } else if (!playing(R)) {
            removeLoadedTop(R);
            loadNextFromQueue(R, false);
        }
    }

    // ------------------------------------------------------------ 曲目

    QJsonObject addTrack(const QJsonObject& t) {
        QString path = t["path"].toString();
        TrackPointer pTrack = Track::newTemporary(path);
        SoundSourceProxy(pTrack).updateTrackFromSource(
                SoundSourceProxy::UpdateTrackFromSourceMode::Once, SyncTrackMetadataParams{});
        const auto sr = pTrack->getSampleRate();
        if (t.contains("bpm") && sr.isValid()) {
            const double bpm = t["bpm"].toDouble();
            const double fb = t["first_beat"].toDouble();
            pTrack->trySetBeats(mixxx::Beats::fromConstTempo(sr,
                    mixxx::audio::FramePos(std::floor(fb * sr.toDouble())),
                    mixxx::Bpm(bpm),
                    QStringLiteral("djstudio-engine")));
        }
        if (t.contains("gain") && t["gain"].toDouble() > 0) {
            pTrack->setReplayGain(mixxx::ReplayGain(t["gain"].toDouble(), mixxx::ReplayGain::kPeakUndefined));
        }
        m_lib[t["id"].toString()] = LibTrack{t["id"].toString(), pTrack};
        QJsonObject r;
        r["id"] = t["id"];
        r["duration"] = pTrack->getDuration();
        r["samplerate"] = static_cast<int>(sr.value());
        r["bpm"] = pTrack->getBpm();
        r["gain"] = pTrack->getReplayGain().getRatio();
        return r;
    }

    // ------------------------------------------------------------ 录音（主输出录成 WAV，或用 Mixxx 的编码器录成 MP3）
    // trim：开头的数字静音不录、结尾的数字静音丢掉（中间的静音照录：有声音接上时补回去）。只在不出声时录（processOne）

    void startRecord(const QString& path, bool trim, QString* err) {
        stopRecord();
        m_rec.reset(new QFile(path));
        if (!m_rec->open(QIODevice::WriteOnly)) {
            *err = QStringLiteral("写不了：") + path;
            m_rec.reset();
            return;
        }
        m_recFrames = 0;
        m_recMisses0 = g_cacheMisses.load();
        m_recTrim = trim;
        m_recStarted = false;
        m_recPendingSilent = 0;
        if (path.endsWith(QLatin1String(".mp3"), Qt::CaseInsensitive)) {
            // 320 kbps CBR（Mixxx 录音设置里的 MP3_Quality 第 11 档、MP3_VBR_MODE 0 = CBR，encodermp3settings.cpp:12-43）
            m_pConfig->set(ConfigKey(QStringLiteral("[Recording]"), QStringLiteral("MP3_Quality")), ConfigValue(11));
            m_pConfig->set(ConfigKey(QStringLiteral("[Recording]"), QStringLiteral("MP3_VBR_MODE")), ConfigValue(0));
            EncoderMp3Settings settings(m_pConfig);
            m_recCb = std::make_unique<FileEncoderCallback>(m_rec.get());
            m_recMp3 = std::make_unique<EncoderMp3>(m_recCb.get());
            m_recMp3->setEncoderSettings(settings);
            if (m_recMp3->initEncoder(mixxx::audio::SampleRate(kSampleRate), err) < 0) {
                if (err->isEmpty()) {
                    *err = QStringLiteral("MP3 编码器初始化失败");
                }
                m_recMp3.reset();
                m_recCb.reset();
                m_rec->close();
                m_rec.reset();
            }
            return;
        }
        writeWavHeader();
    }
    void writeWavHeader() {
        const quint32 sr = kSampleRate, ch = 2, bits = 16;
        const quint32 dataBytes = static_cast<quint32>(m_recFrames * ch * bits / 8);
        QByteArray h;
        auto u32 = [&h](quint32 v) { h.append(reinterpret_cast<const char*>(&v), 4); };
        auto u16 = [&h](quint16 v) { h.append(reinterpret_cast<const char*>(&v), 2); };
        h.append("RIFF");
        u32(36 + dataBytes);
        h.append("WAVEfmt ");
        u32(16);
        u16(1);
        u16(ch);
        u32(sr);
        u32(sr * ch * bits / 8);
        u16(ch * bits / 8);
        u16(bits);
        h.append("data");
        u32(dataBytes);
        m_rec->seek(0);
        m_rec->write(h);
        m_rec->seek(m_rec->size());
    }
    void recordBuffer() {
        if (!m_rec) {
            return;
        }
        const CSAMPLE* p = outBuffer();
        if (m_recTrim) {
            float peak = 0.0f;
            for (int i = 0; i < kBufferSamples; ++i) {
                peak = std::max(peak, std::fabs(p[i]));
            }
            if (peak < 1e-5f) { // -100 dBFS：数字静音（没在放、或推子拉到底）
                if (m_recStarted) {
                    ++m_recPendingSilent;
                }
                return;
            }
            m_recStarted = true;
            if (m_recPendingSilent > 0) { // 中间的静音：后面又有声音了，补回去
                const std::vector<CSAMPLE> zeros(kBufferSamples, 0.0f);
                for (; m_recPendingSilent > 0; --m_recPendingSilent) {
                    writeRecBuffer(zeros.data());
                }
            }
        }
        writeRecBuffer(p);
    }
    void writeRecBuffer(const CSAMPLE* p) {
        m_recFrames += kBufferFrames;
        if (m_recMp3) {
            m_recMp3->encodeBuffer(p, kBufferSamples);
            return;
        }
        QByteArray b;
        b.resize(kBufferSamples * 2);
        auto* s = reinterpret_cast<qint16*>(b.data());
        for (int i = 0; i < kBufferSamples; ++i) {
            float v = std::max(-1.0f, std::min(1.0f, p[i]));
            s[i] = static_cast<qint16>(v * 32767.0f);
        }
        m_rec->write(b);
    }
    void stopRecord() {
        if (m_rec) {
            if (m_recMp3) {
                m_recMp3->flush(); // 编码器里剩下的 + LAME 的 Info 帧（时长、跳转表）写回文件开头
                m_recMp3.reset();
                m_recCb.reset();
            } else {
                writeWavHeader();
            }
            m_rec->close();
            m_rec.reset();
        }
    }

    // ------------------------------------------------------------ v5：四 Deck 原生调度（DJSTUDIO_V5=1）
    //
    // deck 还是 Mixxx 的 deck（解码、变速、loop、EQ、滤波），调度和通道之后的混音换成 djs5/engine5.hpp：
    // - 每个 deck 的 main_mix 关掉：Mixxx 自己的主输出里没有它们（通道缓冲区保持推子前的样子——只有进了主混音的通道
    //   才会被就地乘上推子、过效果单元，channelmixer.cpp:56-96），调度器从通道缓冲区取声音，自己算门、推子、发送效果；
    // - quantize 关掉：起播 / 定位不做相位同步（enginebuffer.cpp:776-791），位置完全由调度器按全场速度图给；
    // - 装载直接走 Deck::slotLoadTrack（主线程），不用 AutoDJ；装好没有看 deck 发的 newTrackLoaded（见 Deck5::loadSeq）。
    // 「控制步」和「处理一块音频」用调度器的 gate 互斥：同一步里对 deck 的改动在同一块音频之前一起生效。

  public:
    int decks() override {
        return kNumDecks;
    }
    void load(int d, const std::string& asset, int gen) override {
        QMutexLocker lock(&m_loadLock);
        Deck5& x = m_d5[d];
        x.gen = 0;
        x.want = true;
        x.wantGen = gen;
        x.wantAsset = QString::fromStdString(asset);
    }
    int loaded(int d) override {
        return m_d5[d].gen.load();
    }
    double position(int d) override {
        // 每块处理完更新一次（EngineBuffer::updateIndicators，enginebuffer.cpp:1484-1495）= 下一块开头的位置
        const auto pos = deckN(d)->getEngineDeck()->getEngineBuffer()->getExactPlayPos();
        return pos.isValid() ? pos.value() / m_d5[d].sr : 0.0;
    }
    void seek(int d, double sec) override {
        // 下一块开头生效（processSeek）；SEEK_EXACT = 不吸附到拍上。曲首之前也可以（那一段读出来是静音）
        deckN(d)->getEngineDeck()->getEngineBuffer()->queueNewPlaypos(
                mixxx::audio::FramePos(sec * m_d5[d].sr), EngineBuffer::SEEK_EXACT);
        m_d5[d].warmGaveUp = false;
        if (!m_audio.active()) {
            warm5(d, sec * m_d5[d].sr); // 不出声（倍速、录音）：目标那一段读进缓存了再往下走
        }
    }
    // 不出声（倍速预演、录音）的时候引擎不等墙钟，会跑到读盘线程前面去：deck 要读的那一段还没进缓存，Mixxx 就给那一块放静音
    // （readaheadmanager.cpp:91-98），等读到了再淡入。定位以后的头一回它还不打日志（notifySeek 把 m_cacheMissExpected 置真，
    // readaheadmanager.cpp:216-221；日志只在 :108 不「意料之中」时打）——也就是每个片段起播、每次跳段的头上可能被吃掉一截，
    // 而上面按日志数的 g_cacheMisses 数不到。出声时没有这个问题：预卷 kPrerollBuffers 块 = 46 毫秒，读盘来得及。
    // 所以不出声时不靠「让一下」碰运气：每处理一块之前、每次定位之后，先问读盘这台 deck 接下来要读的那一段在不在缓存里
    // （CachingReader::read 读到一块临时缓冲区里，全在 = AVAILABLE，cachingreader.h:90-103），不在就提示它去读、等它读好。
    // 这样录出来的东西和电脑多快、文件解码多慢无关。等了 2 秒还没有（文件坏了 / 曲尾比报的短）就不等了，记一次没跟上。
    void warm5(int n, double fromFrame) {
        Deck5& x = m_d5[n];
        if (m_noWarm || x.warmGaveUp || x.gen.load() <= 0 || x.inFlight || !(co(n, "track_loaded") > 0)) {
            return;
        }
        const SINT total = static_cast<SINT>(co(n, "track_samples") / 2) - kWarmFrames; // 曲尾那一点不等（可读的范围可能比报的短）
        const SINT a = std::max<SINT>(0, static_cast<SINT>(std::floor(fromFrame)));
        const SINT b = std::min<SINT>(total, static_cast<SINT>(std::floor(fromFrame)) + kWarmFrames);
        if (b <= a) {
            return;
        }
        CachingReader* reader = deckN(n)->getEngineDeck()->getEngineBuffer()->*privateMember(EngineBufferReader());
        for (int i = 0; i < 10000 && !m_quit; ++i) {
            // 读盘线程交回来的东西（「装好了」、读好的块）要有人收：平时是 EngineBuffer::process 开头收（enginebuffer.cpp:1170），
            // read 自己只在「已经装好」的状态下才收（cachingreader.cpp:320-343）。刚装好的那一下状态还是「在装」，这里又没有在
            // 处理音频——不收的话 read 永远是「没有」
            reader->process();
            if (reader->read(a * 2, (b - a) * 2, false, m_warm.data()) == CachingReader::ReadResult::AVAILABLE) {
                if (i > 0) {
                    m_warmWaits++;
                }
                return;
            }
            Hint h;
            h.frame = a;
            h.frameCount = b - a;
            h.type = Hint::Type::CurrentPosition;
            HintVector hints;
            hints.append(h);
            reader->hintAndMaybeWake(hints);
            // 读盘线程不是提示一下就醒的：hintAndMaybeWake 里的 workReady 只记一笔，要等 EngineMixer::process 末尾的 runWorkers
            // 去叫调度线程、调度线程再叫它（engineworker.cpp:24-36、engineworkerscheduler.cpp:25-65、enginemixer.cpp:833）；
            // 而且 runWorkers 的那一下 wakeAll 不拿锁，调度线程正好不在等的话就丢了——那一块已经在「等着读」，后面的提示不会再记，
            // 没人再叫它，要到 deck 读到下一个 8192 帧的块才连带着醒。这里没有在处理音频，等不来那一下：每一轮直接叫醒读盘线程
            CachingReaderWorker& worker = reader->*privateMember(CachingReaderWorkerOf());
            worker.workReady();
            worker.wakeIfReady();
            QThread::usleep(200);
        }
        x.warmGaveUp = true; // 到下一次定位之前不再等这台 deck
        g_cacheMisses.fetch_add(1);
        std::fprintf(stderr, "v5：deck %d 第 %lld 帧起的那一段等了 2 秒读盘还没读出来，不等了\n", n, static_cast<long long>(a));
    }
    // 每处理一块之前：在放的 deck 接下来要读的那一段（从 ReadAheadManager 读到的地方起）
    void warmDecks5() {
        if (m_audio.active() || m_noWarm) {
            return;
        }
        for (int n = 1; n <= kNumDecks; ++n) {
            if (m_d5[n].gen.load() <= 0 || !(co(n, "play") > 0)) {
                continue;
            }
            ReadAheadManager* ram = deckN(n)->getEngineDeck()->getEngineBuffer()->*privateMember(EngineBufferReadAhead());
            warm5(n, ram->getPlaypos() / 2.0);
        }
    }
    // 控件一律用「没有发送者」的写法（同 ControlObject::set(key, value)，controlobject.cpp）：拿着控件自己的 ControlObject
    // 指针写的话，它不给自己发 valueChanged（controlobject.cpp privateValueChanged：pSender == this 不发），
    // 接在这个信号上的 Mixxx 代码（loop 起止点、EQ 旋钮、速率）就收不到
    void play(int d, bool on) override {
        m_d5[d].play->set(on ? 1.0 : 0.0, nullptr);
    }
    void rate(int d, double ratio) override {
        m_d5[d].rate->set(ratio, nullptr);
    }
    void loop(int d, double s0, double s1, bool on) override {
        Deck5& x = m_d5[d];
        if (on) {
            // 位置单位是「引擎采样」= 帧 × 2（loopingcontrol.cpp:1121-1185）；loop_enabled 写 1 只开 loop，不跳位置
            // （slotLoopEnabledValueChangeRequest，loopingcontrol.cpp:1034-1055）。回绕由 deck 自己在 loop 尾做
            if (x.loopEnabled->get() > 0) {
                x.loopEnabled->set(0.0, nullptr);
            }
            x.loopStart->set(s0 * x.sr * 2.0, nullptr);
            x.loopEnd->set(s1 * x.sr * 2.0, nullptr);
            x.loopEnabled->set(1.0, nullptr);
        } else if (x.loopEnabled->get() > 0) {
            x.loopEnabled->set(0.0, nullptr);
        }
    }
    void param(int d, int p, double v) override {
        Deck5& x = m_d5[d];
        if (p == djs5::P_FILTER) {
            x.filter->set(v, nullptr);
        } else if (p >= 0 && p < 3) {
            x.eq[p]->set(v, nullptr);
        }
    }
    void keylock(int d, bool on) override {
        m_d5[d].keylock->set(on ? 1.0 : 0.0, nullptr);
    }
    void hint(int d, int slot, double sec, bool on) override {
        // 预读点 = hot cue 的位置控件：读盘线程每块都会把各个 hot cue 那里的一段留在缓存里（CueControl::hintReader，
        // cuecontrol.cpp:1277-1291，取的就是这个控件的值）。只写位置，不建 cue（没有 cue 时 hotcuePositionChanged 什么也不做，
        // cuecontrol.cpp:1221-1231）。-1 = 没有
        m_d5[d].hot[slot]->set(on ? sec * m_d5[d].sr * 2.0 : -1.0, nullptr);
    }
    const float* channel(int d) override {
        return m_d5[d].gen.load() > 0 ? m_d5[d].buffer : nullptr;
    }
    double delayFrames() override {
        return m_eqDelay5;
    }

    int run5(double speed, bool wantAudio) {
        // 读盘没跟上（Mixxx 给一块静音）要数得出来：状态里报 misses，v5.perf 里报这一段的次数。
        // 起引擎的一方给 QT_LOGGING_RULES 放开 default 分类才有这条日志（见 countingMessageHandler 上面的说明）。
        // 数到的是下限：一台 deck 每次定位以后的头一回，Mixxx 当作「预料之中」不打日志
        // （readaheadmanager.cpp:108-112、216-219）——那一回数不到
        g_prevMessageHandler = qInstallMessageHandler(countingMessageHandler);
        m_perfMisses0 = g_cacheMisses.load();
        m_v5 = true;
        for (int n = 1; n <= kNumDecks; ++n) {
            const QString g = QString("[Channel%1]").arg(n);
            const auto co5 = [&g](const char* key) { return ControlDoublePrivate::getControl(ConfigKey(g, key)); };
            Deck5& x = m_d5[n];
            x.play = co5("play");
            x.rate = co5("rate_ratio");
            x.loopStart = co5("loop_start_position");
            x.loopEnd = co5("loop_end_position");
            x.loopEnabled = co5("loop_enabled");
            x.keylock = co5("keylock");
            const QString eq = QString("[EqualizerRack1_[Channel%1]_Effect1]").arg(n);
            x.eq[0] = ControlDoublePrivate::getControl(ConfigKey(eq, "parameter1"));
            x.eq[1] = ControlDoublePrivate::getControl(ConfigKey(eq, "parameter2"));
            x.eq[2] = ControlDoublePrivate::getControl(ConfigKey(eq, "parameter3"));
            x.filter = ControlDoublePrivate::getControl(ConfigKey(QString("[QuickEffectRack1_[Channel%1]]").arg(n), "super1"));
            x.buffer = m_pEngineMixer->getChannelBuffer(g);
            QObject::connect(deckN(n), &BaseTrackPlayer::newTrackLoaded, deckN(n), [this, n](TrackPointer) {
                m_d5[n].loadSeq++; // 主线程（deckN(n) 所在的线程）
            });
            for (int h = 0; h < djs5::kHints; ++h) {
                x.hot[h] = co5(QString("hotcue_%1_position").arg(h + 1).toLatin1().constData());
                if (!x.hot[h]) {
                    std::fprintf(stderr, "deck %d 没有 hot cue %d\n", n, h + 1);
                    return 4;
                }
            }
            for (const auto& c : {x.play, x.rate, x.loopStart, x.loopEnd, x.loopEnabled, x.keylock, x.eq[0], x.eq[1],
                         x.eq[2], x.filter}) {
                if (!c) {
                    std::fprintf(stderr, "deck %d 的控件不全\n", n);
                    return 4;
                }
            }
            ControlObject::set(ConfigKey(g, "quantize"), 0.0);
            ControlObject::set(ConfigKey(g, "keylock"), 0.0);
            ControlObject::set(ConfigKey(g, "main_mix"), 0.0);
            ControlObject::set(ConfigKey(g, "orientation"), 1.0);
            ControlObject::set(ConfigKey(g, "volume"), 1.0);
        }
        m_eqDelay5 = eqDelayFrames();
        m_out5.assign(kBufferSamples, 0.0f);
        m_e5 = std::make_unique<djs5::Engine5>(*this, kSampleRate, kBufferFrames,
                [](int sr) { return std::unique_ptr<djs5::Reverb>(new PlateReverb(sr)); });
        // 主输出的限幅器默认开（两首歌叠着、再加回声这类效果会超过满刻度：不压就是硬削波）。
        // DJSTUDIO_NO_LIMITER=1 关掉（量没压过的电平时用）
        m_e5->setLimiter(qEnvironmentVariableIntValue("DJSTUDIO_NO_LIMITER") == 0);
        const QString fake = qEnvironmentVariable("DJSTUDIO_AUDIO_FAKE");
        // 出声时在声卡回调里处理；全场暂停 / 静音预运行 / 冻结时这边放静音，不碰引擎
        const auto render = [this](float* out) {
            std::lock_guard<std::recursive_mutex> lock(m_e5->gate());
            if (m_frozen || m_e5->frozen() || m_e5->prerunning()) {
                std::fill(out, out + kBufferSamples, 0.0f);
                return;
            }
            process5(true);
            std::copy(m_out5.begin(), m_out5.end(), out);
            // 这一块做完了：叫醒主线程，让它马上把下一块的控制步做好（不等它的 1 毫秒定时——系统把定时器拖长的时候也赶得上）
            m_rendered.fetch_add(1, std::memory_order_relaxed);
            m_wakeCv.notify_one();
        };
#ifdef __APPLE__
        // 主线程（控制步、装载曲目、回命令）按「用户正在用」的优先级排：这个进程没有窗口，不提的话机器一忙就被排到后面去
        pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
#endif
        if (wantAudio && speed == 1.0 && !m_audio.open(render, fake)) {
            std::fprintf(stderr, "没有声音：%s\n", m_audio.m_error.toUtf8().constData());
        }

        QMutex inLock;
        std::deque<std::string> inbox;
        std::atomic<bool> eof{false};
        std::thread reader([&] {
            std::string line;
            while (std::getline(std::cin, line)) {
                QMutexLocker lock(&inLock);
                inbox.push_back(line);
            }
            eof = true;
        });
        reader.detach();

        const qint64 t0 = mixxx::Time::elapsed().toIntegerMillis();
        double heldMs = 0.0; // 不走时钟的墙钟时间（全场暂停、冻结、预运行跑掉的）：不出声时不拿它去追
        qint64 lastWall = 0, lastStatus = -1000;
        quint64 seenBlocks = 0;
        auto loopAt = std::chrono::steady_clock::now();
        while (!m_quit && !eof) {
            { // 主循环这一圈离上一圈多久（v5.perf 里报最长的一次：主线程被卡过多久）
                const auto now = std::chrono::steady_clock::now();
                m_loopMaxMs = std::max(m_loopMaxMs, std::chrono::duration<double, std::milli>(now - loopAt).count());
                loopAt = now;
            }
            m_audio.followDefault();
            std::deque<std::string> lines;
            {
                QMutexLocker lock(&inLock);
                lines.swap(inbox);
            }
            for (auto& line : lines) {
                if (!line.empty() && line[0] == '#') {
                    command5(line.substr(1));
                }
            }
            const qint64 wall = mixxx::Time::elapsed().toIntegerMillis() - t0;
            if (m_frozen || m_e5->frozen()) {
                heldMs += static_cast<double>(wall - lastWall);
            }
            lastWall = wall;
            if (!m_frozen) {
                serviceLoads5();
                if (m_audio.active()) {
                    prerun5();
                    m_e5->controlStep(); // 下一块音频的控制步（声卡回调来之前做好）
                } else {
                    prerun5();
                    int n = 0;
                    while (!m_e5->frozen() && !m_e5->prerunning() && engineMs() < (wall - heldMs) * speed && n < 64) {
                        if (n > 0) {
                            // 一口气连着补块（倍速不出声；原速卡了一下之后）会跑到读盘线程前面去：它只往前预读两块
                            // （cachingreader.cpp kDefaultHintFrames = 1024），没读到的那一块 Mixxx 给那台 deck 放静音
                            // （Mac 的构建机上四个脉冲里少过一个）。和静音预跑一样，连着的块之间让一下。
                            // 一次只出一块时（原速的常态）不等。（现在每块之前还会等读盘读好——warm5；这一下只是让它少等）
                            if (!m_starve) {
                                QThread::usleep(150);
                            }
                        }
                        std::lock_guard<std::recursive_mutex> lock(m_e5->gate());
                        process5(false);
                        recordBuffer();
                        ++n;
                    }
                    if (n >= 64) { // 跟不上倍速（或者预运行刚跑完）：不攒着以后猛追
                        heldMs = wall - engineMs() / speed;
                    }
                }
                QCoreApplication::processEvents();
            }
            for (const std::string& m : m_e5->drain()) {
                emitLine("@" + m);
            }
            if (!m_frozen && wall - lastStatus >= 50) {
                lastStatus = wall;
                djs5::Json st5 = m_e5->status();
                st5.set("misses", g_cacheMisses.load() - m_startMisses5); // 这一场里读盘没跟上的次数（每次 = 某台 deck 一块静音）
                emitStatus("@" + st5.dump());
            }
            { // 等下一圈：最多 1 毫秒；声卡刚处理完一块就马上醒
                std::unique_lock<std::mutex> lock(m_wakeMx);
                m_wakeCv.wait_for(lock, std::chrono::milliseconds(1),
                        [&] { return m_rendered.load(std::memory_order_relaxed) != seenBlocks; });
                seenBlocks = m_rendered.load(std::memory_order_relaxed);
            }
        }
        stopRecord();
        m_audio.close();
        return 0;
    }

  private:
    struct Deck5 {
        QSharedPointer<ControlDoublePrivate> play, rate, loopStart, loopEnd, loopEnabled, keylock, eq[3], filter;
        QSharedPointer<ControlDoublePrivate> hot[djs5::kHints];
        const CSAMPLE* buffer = nullptr;
        std::atomic<int> gen{0}; // 装好的代数（负 = 那一代没装上）
        double sr = kSampleRate;
        bool want = false; // 调度器要装的（load() 可能在声卡线程里调，主线程来做）
        int wantGen = 0;
        QString wantAsset;
        int loadingGen = 0;
        TrackPointer loadingTrack;
        qint64 loadingSince = 0;
        // 装好没有不能只看 track_loaded：deck 上本来有曲子的话它一直是 1（要等读盘线程真的开始装才会动），
        // Deck::getLoadedTrack 又是一交给 deck 就换成新的（basetrackplayer.cpp:316、521-536）——两样都对上了，新曲其实还没开始装。
        // 装完的记号是 BaseTrackPlayer::newTrackLoaded（basetrackplayer.cpp:666）：读盘线程把装载的收尾全做完
        // （清掉排着的定位、CueControl 定位到 cue，enginebuffer.cpp:536-577）以后才发到主线程
        int loadSeq = 0;      // newTrackLoaded 来过几回（主线程）
        int loadSeqAsked = 0; // 交给 deck 那一刻的 loadSeq
        bool inFlight = false; // 交给 deck 了、还没装完
        bool warmGaveUp = false; // 等读盘等不到（warm5）：到下一次定位之前不再等
    };

    // 处理一块音频（拿着 gate）：控制步没来得及跑就先补上，然后 Mixxx 的 deck，再是 v5 的混音
    void process5(bool countLate) {
        m_e5->preProcess(countLate);
        warmDecks5(); // 不出声时：等读盘把这一块要读的读进缓存（见 warm5）
        const auto t0 = std::chrono::steady_clock::now();
        m_pEngineMixer->process(kBufferSamples);
        m_e5->render(m_out5.data());
        const double us = std::chrono::duration<double, std::micro>(std::chrono::steady_clock::now() - t0).count();
        m_perfN++;
        m_perfSumUs += us;
        m_perfMaxUs = std::max(m_perfMaxUs, us);
        const double budgetUs = kBufferFrames * 1e6 / kSampleRate;
        m_perfOver += us > budgetUs ? 1 : 0;       // 这一块算超了预算（真在出声的话就是一次欠载）
        m_perfHalf += us > 0.5 * budgetUs ? 1 : 0; // 超过一半预算的
        updateMeters();
        m_engineFrames += kBufferFrames;
    }
    // 静音预运行（定位到中间：把效果的历史补出来）：不看时钟，尽快处理到听得见的那一拍前面。
    // 每块之间让一下读盘线程（跑得比它快的话那一块是静音，readaheadmanager.cpp:93-100）
    void prerun5() {
        int n = 0;
        while (m_e5->prerunning() && !m_quit) {
            {
                std::lock_guard<std::recursive_mutex> lock(m_e5->gate());
                process5(false);
            }
            if (++n % 32 == 0) {
                serviceLoads5();
                QCoreApplication::processEvents();
            }
            if (!m_starve) {
                QThread::usleep(150);
            }
        }
    }
    // 主线程：调度器要装的曲目交给 deck，装好了（或者装不上）记下代数
    void serviceLoads5() {
        const qint64 now = mixxx::Time::elapsed().toIntegerMillis();
        for (int n = 1; n <= kNumDecks; ++n) {
            Deck5& x = m_d5[n];
            bool want = false;
            int gen = 0;
            QString asset;
            {
                QMutexLocker lock(&m_loadLock);
                if (x.want) {
                    want = true;
                    gen = x.wantGen;
                    asset = x.wantAsset;
                    x.want = false;
                }
            }
            if (want) {
                x.loadingGen = 0;
                auto it = m_lib.find(asset);
                if (it == m_lib.end() || !QFileInfo(it->second.track->getLocation()).isReadable()) {
                    std::fprintf(stderr, "v5：deck %d 装不上 %s（曲库里没有 / 文件读不了）\n", n, asset.toUtf8().constData());
                    x.gen = -gen;
                } else if (x.inFlight && x.loadingTrack == it->second.track) {
                    x.loadingGen = gen; // 这一首正在装：等它装完，记成新的代数
                } else if (!x.inFlight && co(n, "track_loaded") > 0 && deckN(n)->getLoadedTrack() == it->second.track && !playing(n)) {
                    x.gen = gen; // 这个 deck 上已经是这首：不重装
                } else {
                    ControlObject::set(ConfigKey(QString("[Channel%1]").arg(n), "play"), 0.0);
                    x.loadSeqAsked = x.loadSeq;
                    deckN(n)->slotLoadTrack(it->second.track, false);
                    x.loadingGen = gen;
                    x.loadingTrack = it->second.track;
                    x.loadingSince = now;
                    x.inFlight = true;
                }
            }
            if (x.inFlight) {
                const bool done = x.loadSeq != x.loadSeqAsked && co(n, "track_loaded") > 0 && co(n, "track_samples") > 0 &&
                        deckN(n)->getLoadedTrack() == x.loadingTrack;
                // 装不上的话 deck 会把曲子退出来（basetrackplayer.cpp:540-548、573-590）：不用等到超时
                const bool failed = !done && (!deckN(n)->getLoadedTrack() || now - x.loadingSince > 15000);
                if (done) {
                    const auto sr = x.loadingTrack->getSampleRate();
                    x.sr = sr.isValid() ? sr.toDouble() : static_cast<double>(kSampleRate);
                } else if (failed) {
                    std::fprintf(stderr, "v5：deck %d 没装上（%s）\n", n, deckN(n)->getLoadedTrack() ? "等了 15 秒" : "文件打不开");
                }
                if (done || failed) {
                    if (x.loadingGen) {
                        x.gen = done ? x.loadingGen : -x.loadingGen;
                    }
                    x.loadingGen = 0;
                    x.loadingTrack.reset();
                    x.inFlight = false;
                }
            }
        }
    }
    void command5(const std::string& text) {
        djs5::Json c;
        try {
            c = djs5::Json::parse(text);
        } catch (const std::exception& e) {
            emitLine(std::string("#{\"ok\":false,\"err\":\"bad json\"}"));
            return;
        }
        const std::string cmd = c["cmd"].str("");
        if (cmd.rfind("v5.", 0) != 0) {
            command(QJsonDocument::fromJson(QByteArray::fromStdString(text)).object());
            return;
        }
        djs5::Json r;
        if (cmd == "v5.perf") { // 每块音频（Mixxx 的 deck + v5 混音）的处理时间；读一次清一次
            r = djs5::Json::object();
            r.set("ok", true).set("buffers", static_cast<long long>(m_perfN));
            r.set("avg_us", m_perfN ? m_perfSumUs / static_cast<double>(m_perfN) : 0.0).set("max_us", m_perfMaxUs);
            r.set("budget_us", kBufferFrames * 1e6 / kSampleRate).set("late", m_e5->lateSteps());
            r.set("over", static_cast<long long>(m_perfOver)).set("over_half", static_cast<long long>(m_perfHalf));
            r.set("cache_misses", g_cacheMisses.load() - m_perfMisses0); // 这一段里读盘没跟上几次
            r.set("reader_waits", static_cast<double>(m_warmWaits)); // 不出声时等过读盘几回（等到了，不算没跟上）
            // 主线程和往外写的情况（「晚了」的原因就在这几个数里）：主循环最长一圈多久；
            // 紧挨着上一块来的回调（设备一次要好几块，不算晚）；对面读得慢时换掉的状态帧、队列最长排到几条
            long long dropped = 0, backlog = 0;
            outQueue().stats(&dropped, &backlog);
            r.set("loop_max_ms", m_loopMaxMs).set("burst", m_e5->burstSteps());
            r.set("status_dropped", dropped).set("out_backlog", backlog);
            m_loopMaxMs = 0.0;
            m_perfMisses0 = g_cacheMisses.load();
            r.set("underruns", static_cast<long long>(m_audio.info()["underruns"].toDouble()));
            m_perfN = m_perfOver = m_perfHalf = 0;
            m_perfSumUs = m_perfMaxUs = 0.0;
        } else {
            r = m_e5->command(c);
            if (cmd == "v5.start") {
                m_startMisses5 = g_cacheMisses.load(); // 每一场从 0 数
            }
            if (cmd == "v5.caps") {
                r.set("engine", "mixxx-2.5.6").set("eq_delay_ms", m_eqDelay5 * 1000.0 / kSampleRate);
            }
        }
        r.set("_id", c["_id"]);
        emitLine("#" + r.dump());
    }

    // ------------------------------------------------------------ 离线渲染（--render，对时测试用）

  public:
    int render(const QString& path, const QString& outPath, double seconds, double startSec) {
        QJsonObject t;
        t["id"] = QStringLiteral("r");
        t["path"] = path;
        addTrack(t);
        scheduleLoad(1, QStringLiteral("r"), false);
        // 停着走引擎，直到装载完成（读盘线程装好后在引擎处理里回报，见 CachingReader::process）
        const auto idle = [this](int n) {
            for (int i = 0; i < n; ++i) {
                m_pEngineMixer->process(kBufferSamples);
                QCoreApplication::processEvents();
                QThread::msleep(2);
            }
        };
        for (int i = 0; i < 2500 && !(co(1, "track_loaded") > 0 && co(1, "track_samples") > 0); ++i) {
            idle(1);
        }
        if (!(co(1, "track_loaded") > 0)) {
            std::fprintf(stderr, "装载失败：%s\n", path.toUtf8().constData());
            return 1;
        }
        TrackPointer track = deckN(1)->getLoadedTrack();
        const double sr = track->getSampleRate().toDouble();
        // track_loaded 变成 1 的时候装载还没收尾：读盘线程在 EngineBuffer::slotTrackLoaded 里先置 track_loaded（enginebuffer.cpp:549），
        // 后面才清掉排着队的定位（:560）、再让 CueControl 定位到曲首（notifyTrackLoaded → CueControl::trackLoaded → seekOnLoad，
        // cuecontrol.cpp:468-593）。一看到 track_loaded 就定位，这一次定位可能被后面那两步盖掉——CI 上出过一次：
        // 要从 10 秒起播，实际从第 0 帧放的。所以先让装载走完，定位以后再看位置对不对，不对就重新定位。
        idle(20);
        EngineBuffer* eb = deckN(1)->getEngineDeck()->getEngineBuffer();
        double start = 0.0;
        for (int attempt = 0; attempt < 10; ++attempt) {
            ControlObject::set(ConfigKey("[Channel1]", "playposition"), startSec * sr / (co(1, "track_samples") / 2));
            idle(100); // 定位 + 让读盘线程把开头几块读进缓存
            start = eb->getExactPlayPos().value();
            if (std::abs(start - startSec * sr) < 0.05 * sr) {
                break;
            }
            std::fprintf(stderr, "定位到 %.3f 秒没成（现在在第 %.0f 帧），再来一次\n", startSec, start);
        }
        ControlObject::set(ConfigKey("[Channel1]", "play"), 1.0);
        QFile f(outPath);
        if (!f.open(QIODevice::WriteOnly)) {
            std::fprintf(stderr, "写不了：%s\n", outPath.toUtf8().constData());
            return 1;
        }
        const long buffers = static_cast<long>(std::ceil(seconds * kSampleRate / kBufferFrames));
        std::vector<float> mono(kBufferFrames);
        for (long b = 0; b < buffers; ++b) {
            m_pEngineMixer->process(kBufferSamples);
            const CSAMPLE* p = m_pEngineMixer->getMainBuffer();
            for (int i = 0; i < kBufferFrames; ++i) {
                mono[static_cast<size_t>(i)] = 0.70710678f * (p[2 * i] + p[2 * i + 1]);
            }
            f.write(reinterpret_cast<const char*>(mono.data()), kBufferFrames * sizeof(float));
            QThread::msleep(1); // 让读盘线程跟上（真放的时候它有 11.6 ms）
        }
        QJsonObject o;
        o["start"] = start; // 输出第 i 点 = 曲目第 start + i 帧（原速、曲目 44100 Hz 时），再晚 eq_delay 帧（EQ 群延迟）
        o["eq_delay"] = eqDelayFrames();
        o["track_rate"] = sr;
        o["rate"] = kSampleRate;
        emitLine(QJsonDocument(o).toJson(QJsonDocument::Compact).toStdString());
        return 0;
    }

  private:
    // ------------------------------------------------------------ 状态

    QJsonObject state() {
        QJsonObject o;
        o["t"] = static_cast<qint64>(engineMs());
        o["autodj"] = m_adj;
        QJsonArray q;
        for (const auto& id : m_queue) {
            q.append(id);
        }
        o["queue"] = q;
        QJsonArray loads;
        for (const auto& l : m_loadLog) {
            loads.append(QJsonArray{l.t, l.deck, l.id});
        }
        o["loads"] = loads;
        o["crossfader"] = m_crossfader->get();
        o["xFaderMode"] = ControlObject::get(ConfigKey("[Mixer Profile]", "xFaderMode"));
        o["audio"] = audioInfo();
        QJsonArray decks;
        // 这个命令是 v4 那条路的（DJStudio.js + AutoDJ，两台 Deck）：调用方按两台来读，所以只报 deck 1、2。
        // 四 Deck 的状态走 v5.state（按名字的 Deck 列表）
        for (int n = 1; n <= kV4Decks; ++n) {
            QJsonObject d;
            d["n"] = n;
            QString id = loadedId(n);
            d["id"] = id.isEmpty() ? QJsonValue() : QJsonValue(id);
            d["playing"] = playing(n);
            EngineBuffer* eb = deckN(n)->getEngineDeck()->getEngineBuffer();
            TrackPointer t = deckN(n)->getLoadedTrack();
            const auto pos = eb->getExactPlayPos();
            double posSec = 0, beat = 0;
            if (t && pos.isValid() && t->getSampleRate().isValid()) {
                posSec = pos.value() / t->getSampleRate().toDouble();
                auto beats = t->getBeats();
                if (beats) {
                    // 恒定网格：用首个标记推算拍号（与 Python 侧 Grid 一致）
                    const auto first = beats->firstBeat();
                    const double bpm = beats->getBpmInRange(mixxx::audio::kStartFramePos,
                                                     mixxx::audio::FramePos(t->getDuration() *
                                                             t->getSampleRate().toDouble()))
                                               .value();
                    beat = (pos.value() - first.value()) / t->getSampleRate().toDouble() * bpm / 60.0;
                }
            }
            d["pos"] = posSec;
            d["beat"] = beat;
            d["bpm"] = co(n, "bpm");
            d["rate"] = co(n, "rate_ratio");
            d["volume"] = co(n, "volume");
            decks.append(d);
        }
        o["decks"] = decks;
        return o;
    }

    // ------------------------------------------------------------ 命令

    void command(const QJsonObject& c) {
        QJsonObject r;
        r["_id"] = c["_id"];
        const QString cmd = c["cmd"].toString();
        if (cmd == "library") {
            QJsonArray out;
            for (const auto& v : c["tracks"].toArray()) {
                out.append(addTrack(v.toObject()));
            }
            r["ok"] = true;
            r["tracks"] = out;
        } else if (cmd == "queue") {
            m_queue.clear();
            for (const auto& v : c["ids"].toArray()) {
                m_queue.push_back(v.toString());
            }
            r["ok"] = true;
        } else if (cmd == "load") {
            scheduleLoad(c["deck"].toInt(), c["id"].toString(), false);
            r["ok"] = true;
        } else if (cmd == "freeze") {
            m_frozen = true;
            m_ctrl->frozen = true;
            r["ok"] = true;
        } else if (cmd == "unfreeze") {
            m_frozen = false;
            m_ctrl->frozen = false;
            r["ok"] = true;
        } else if (cmd == "state") {
            r = state();
            r["_id"] = c["_id"];
        } else if (cmd == "audio") {
            if (c["reopen"].toBool()) {
                m_audio.followDefault(true); // 测试：不管系统换没换都重开一次
            }
            r = audioInfo();
            r["_id"] = c["_id"];
        } else if (cmd == "get") {
            r["v"] = ControlObject::get(ConfigKey(c["group"].toString(), c["key"].toString()));
        } else if (cmd == "set") {
            ControlObject::set(ConfigKey(c["group"].toString(), c["key"].toString()), c["value"].toDouble());
            r["ok"] = true;
        } else if (cmd == "record") {
            QString err;
            startRecord(c["path"].toString(), c["trim"].toBool(), &err);
            r["ok"] = static_cast<bool>(m_rec);
            r["frame"] = static_cast<qint64>(m_engineFrames.load()); // 录音的第 0 帧 = 引擎的第几帧（测试里对帧用）
            if (!err.isEmpty()) {
                r["err"] = err;
            }
        } else if (cmd == "record_stop") {
            r["frames"] = static_cast<double>(m_recFrames); // 录下来的长度（帧，44.1 kHz）
            r["seconds"] = static_cast<double>(m_recFrames) / kSampleRate;
            // 录音期间读盘跟不上的次数（只在引擎时钟下数）：> 0 = 录音里有静音缺口
            r["cache_misses"] = m_clocked ? g_cacheMisses.load() - m_recMisses0 : -1;
            stopRecord();
            r["ok"] = true;
        } else if (cmd == "quit") {
            m_quit = true;
            r["ok"] = true;
        } else {
            r["ok"] = false;
            r["err"] = QString(QStringLiteral("unknown command ") + cmd);
        }
        emitLine("#" + QJsonDocument(r).toJson(QJsonDocument::Compact).toStdString());
    }

    struct LoadEntry {
        qint64 t;
        int deck;
        QString id;
    };

    UserSettingsPointer m_pConfig;
    std::unique_ptr<mixxx::ControlIndicatorTimer> m_pControlIndicatorTimer;
    ChannelHandleFactoryPointer m_pChannelHandleFactory;
    std::unique_ptr<ControlObject> m_pNumDecks;
    std::unique_ptr<ControlObject> m_pNumSamplers;
    std::unique_ptr<ControlObject> m_pNumPreviewDecks;
    EffectsManager* m_pEffectsManager = nullptr;
    OutputEngineMixer* m_pEngineMixer = nullptr;
    std::map<int, Deck*> m_decks;
    std::unique_ptr<EngineController> m_ctrl;
    std::unique_ptr<ControlPushButton> m_autoDJEnabled;
    std::unique_ptr<ControlPushButton> m_skipNext;
    ControlObject* m_crossfader = nullptr;
    std::map<QString, LibTrack> m_lib;
    std::deque<QString> m_queue;
    std::vector<LoadEntry> m_loadLog;
    std::vector<std::function<void()>> m_pending;
    QString m_adj = "DISABLED";
    std::unique_ptr<QFile> m_rec;
    std::unique_ptr<FileEncoderCallback> m_recCb;
    std::unique_ptr<EncoderMp3> m_recMp3;
    qint64 m_recFrames = 0;
    int m_recMisses0 = 0;
    int m_perfMisses0 = 0, m_startMisses5 = 0;
    bool m_recTrim = false;
    bool m_recStarted = false;
    long m_recPendingSilent = 0;
    static constexpr double kClockTickMs = 20.0; // = DJStudio.TICK_MS
    bool m_clocked = false;
    double m_nextTickMs = 0.0;
    std::unique_ptr<ControlObject> m_clockMode;
    std::unique_ptr<ControlObject> m_clockMs;
    std::unique_ptr<ControlObject> m_tick;
    std::atomic<qint64> m_engineFrames{0};
    std::atomic<bool> m_frozen{false};
    bool m_quit = false;
    struct LevelMeter {
        double ms = 0.0, pk = 0.0;
        std::unique_ptr<ControlObject> level, peak;
    };
    LevelMeter m_meters[kNumDecks + 1];
    // v5
    bool m_v5 = false;
    std::unique_ptr<djs5::Engine5> m_e5;
    Deck5 m_d5[kNumDecks + 1];
    QMutex m_loadLock;
    std::vector<float> m_out5;
    static constexpr SINT kWarmFrames = 4096; // 每块之前保证读盘已经读好的那一段（4 块；变速、Key Lock 的拉伸器会多读一点）
    std::vector<CSAMPLE> m_warm = std::vector<CSAMPLE>(static_cast<size_t>(kWarmFrames) * 2);
    long m_warmWaits = 0; // 等过读盘几回（v5.perf 里报）
    double m_loopMaxMs = 0.0; // 主循环最长的一圈（v5.perf 里报，读一次清一次）
    std::mutex m_wakeMx; // 声卡回调 → 主线程：「这一块做完了」
    std::condition_variable m_wakeCv;
    std::atomic<quint64> m_rendered{0};
    // 只给测试用的两个开关：DJSTUDIO_TEST_STARVE_READER=1 连着处理时不让读盘线程（最坏的情况）；
    // DJSTUDIO_TEST_NO_WARM=1 不等读盘（0.4.6 之前的做法）。量出来的数在 docs/V5_G0.md「录成 MP3」
    const bool m_starve = qEnvironmentVariableIntValue("DJSTUDIO_TEST_STARVE_READER") != 0;
    const bool m_noWarm = qEnvironmentVariableIntValue("DJSTUDIO_TEST_NO_WARM") != 0;
    double m_eqDelay5 = 0.0;
    long long m_perfN = 0, m_perfOver = 0, m_perfHalf = 0;
    double m_perfSumUs = 0.0, m_perfMaxUs = 0.0;
    std::unique_ptr<ControlObject> m_metersFlag;
    AudioOut m_audio;
};

// ------------------------------------------------------------ 分析用：读信息、解码

namespace {

int probeFile(const QString& path) {
    TrackPointer t = Track::newTemporary(path);
    // 只读文件里的标签（没有标签就是空的；不像 Mixxx 曲库那样从文件名猜艺人 / 标题）
    mixxx::TrackMetadata meta;
    SoundSourceProxy(t).importTrackMetadataAndCoverImage(&meta, nullptr, false);
    mixxx::AudioSource::OpenParams params;
    const auto src = SoundSourceProxy(t).openAudioSource(params);
    QJsonObject o;
    if (!src) {
        o["error"] = QStringLiteral("打不开（不支持的格式或文件损坏）");
        emitLine(QJsonDocument(o).toJson(QJsonDocument::Compact).toStdString());
        return 1;
    }
    const auto sr = src->getSignalInfo().getSampleRate();
    o["duration"] = static_cast<double>(src->frameLength()) / sr.toDouble();
    o["samplerate"] = static_cast<int>(sr.value());
    o["channels"] = static_cast<int>(src->getSignalInfo().getChannelCount());
    o["first_frame"] = static_cast<qint64>(src->frameIndexRange().start()); // 解码器起点（Mac 的 CoreAudio 不是 0）
    o["bitrate"] = static_cast<int>(meta.getStreamInfo().getBitrate().value()) * 1000;
    o["codec"] = QFileInfo(path).suffix().toLower();
    o["title"] = meta.getTrackInfo().getTitle();
    o["artist"] = meta.getTrackInfo().getArtist();
    o["album"] = meta.getAlbumInfo().getTitle();
    emitLine(QJsonDocument(o).toJson(QJsonDocument::Compact).toStdString());
    return 0;
}

// 加窗 sinc 重采样（Blackman 窗，每边 32 个零点），把单声道信号从 srIn 换到 srOut。
// 采样率是整数：srOut / srIn = L / M（约分后），输出第 i 点落在输入 i·M/L，小数部分只有 L 种，滤波系数预先算好。
std::vector<float> resample(const std::vector<float>& x, int srIn, int srOut) {
    if (srIn == srOut) {
        return x;
    }
    const long g = std::gcd(srIn, srOut);
    const long L = srOut / g, M = srIn / g;
    const double cutoff = std::min(1.0, static_cast<double>(srOut) / srIn) * 0.95; // 相对输入奈奎斯特
    const double width = 32 / cutoff;                                              // 半宽，输入采样数
    const long H = static_cast<long>(std::ceil(width));
    std::vector<float> table(static_cast<size_t>(L * 2 * H));
    for (long p = 0; p < L; ++p) {
        const double frac = static_cast<double>(p) / L;
        for (long j = -H + 1; j <= H; ++j) {
            const double d = j - frac;
            double w = 0.0;
            if (std::abs(d) < width) {
                const double t = d * cutoff;
                const double sinc = t == 0.0 ? 1.0 : std::sin(kPi * t) / (kPi * t);
                w = sinc * cutoff * (0.42 + 0.5 * std::cos(kPi * d / width) + 0.08 * std::cos(2 * kPi * d / width));
            }
            table[static_cast<size_t>(p * 2 * H + (j + H - 1))] = static_cast<float>(w);
        }
    }
    const long nIn = static_cast<long>(x.size());
    const long n = static_cast<long>(static_cast<double>(nIn) * L / M);
    std::vector<float> y(static_cast<size_t>(n));
    for (long i = 0; i < n; ++i) {
        const long pos = i * M;
        const long base = pos / L, p = pos % L;
        const float* w = &table[static_cast<size_t>(p * 2 * H)];
        float acc = 0.0f;
        for (long j = -H + 1; j <= H; ++j) {
            const long k = base + j;
            if (k >= 0 && k < nIn) {
                acc += x[static_cast<size_t>(k)] * w[j + H - 1];
            }
        }
        y[static_cast<size_t>(i)] = acc;
    }
    return y;
}

// 响度（LUFS，ITU-R BS.1770-4 / EBU R128 积分响度）和采样峰值：按解码出的立体声算（单声道文件只算一个声道）。
// K 计权两级双二阶滤波器的系数按采样率由模拟原型推出（与 48 kHz 的标准系数一致）。
class Loudness {
  public:
    Loudness(double fs, int channels)
            : m_channels(channels), m_sub(static_cast<long>(std::lround(fs * 0.1))) {
        const double pi = kPi;
        double K = std::tan(pi * 1681.974450955533 / fs);
        const double Vh = std::pow(10.0, 3.999843853973347 / 20.0), Vb = std::pow(Vh, 0.4996667741545416);
        const double Q1 = 0.7071752369554196;
        double a0 = 1.0 + K / Q1 + K * K;
        m_s1 = {(Vh + Vb * K / Q1 + K * K) / a0, 2.0 * (K * K - Vh) / a0, (Vh - Vb * K / Q1 + K * K) / a0,
                2.0 * (K * K - 1.0) / a0, (1.0 - K / Q1 + K * K) / a0};
        K = std::tan(pi * 38.13547087602444 / fs);
        const double Q2 = 0.5003270373238773;
        a0 = 1.0 + K / Q2 + K * K;
        m_s2 = {1.0, -2.0, 1.0, 2.0 * (K * K - 1.0) / a0, (1.0 - K / Q2 + K * K) / a0};
    }
    void add(float l, float r) {
        m_peak = std::max({m_peak, std::fabs(l), std::fabs(r)});
        double sum = sq(0, l);
        if (m_channels > 1) {
            sum += sq(1, r);
        }
        m_acc += sum;
        if (++m_n == m_sub) {
            m_subs.push_back(m_acc / static_cast<double>(m_sub));
            m_acc = 0.0;
            m_n = 0;
        }
    }
    double lufs() const {
        std::vector<double> blocks; // 400 ms 块（4 个 100 ms 子块），每 100 ms 一块
        for (size_t i = 0; i + 4 <= m_subs.size(); ++i) {
            blocks.push_back((m_subs[i] + m_subs[i + 1] + m_subs[i + 2] + m_subs[i + 3]) / 4.0);
        }
        const auto L = [](double z) { return -0.691 + 10.0 * std::log10(std::max(z, 1e-12)); };
        double sum = 0.0;
        int n = 0;
        for (double z : blocks) {
            if (L(z) > -70.0) {
                sum += z;
                ++n;
            }
        }
        if (n == 0) {
            return -70.0;
        }
        const double rel = L(sum / n) - 10.0;
        sum = 0.0;
        n = 0;
        for (double z : blocks) {
            if (L(z) > -70.0 && L(z) > rel) {
                sum += z;
                ++n;
            }
        }
        return n ? L(sum / n) : -70.0;
    }
    double peak() const {
        return m_peak;
    }

  private:
    struct Biquad {
        double b0, b1, b2, a1, a2;
    };
    double sq(int ch, float x) {
        double* z = m_z[ch];
        // 两级直接 II 型转置
        double y = m_s1.b0 * x + z[0];
        z[0] = m_s1.b1 * x - m_s1.a1 * y + z[1];
        z[1] = m_s1.b2 * x - m_s1.a2 * y;
        const double y2 = m_s2.b0 * y + z[2];
        z[2] = m_s2.b1 * y - m_s2.a1 * y2 + z[3];
        z[3] = m_s2.b2 * y - m_s2.a2 * y2;
        return y2 * y2;
    }
    int m_channels;
    long m_sub;
    Biquad m_s1{}, m_s2{};
    double m_z[2][4] = {{0, 0, 0, 0}, {0, 0, 0, 0}};
    double m_acc = 0.0;
    long m_n = 0;
    std::vector<double> m_subs;
    float m_peak = 0.0f;
};

int decodeFile(const QString& path, const QString& outPath, int srOut) {
    TrackPointer t = Track::newTemporary(path);
    mixxx::AudioSource::OpenParams params;
    params.setChannelCount(mixxx::audio::ChannelCount::stereo());
    const auto src = SoundSourceProxy(t).openAudioSource(params);
    if (!src) {
        std::fprintf(stderr, "打不开：%s\n", path.toUtf8().constData());
        return 1;
    }
    const auto sr = src->getSignalInfo().getSampleRate();
    const int ch = static_cast<int>(src->getSignalInfo().getChannelCount());
    mixxx::AudioSourceStereoProxy proxy(src, 65536);
    Loudness loud(sr.toDouble(), ch);
    mixxx::SampleBuffer buffer(65536 * 2);
    std::vector<float> mono;
    mono.reserve(static_cast<size_t>(src->frameLength()));
    mixxx::IndexRange remaining = src->frameIndexRange();
    // 输出第 i 点必须是播放时曲目的第 i 帧（拍线、波形都按它算）。Mixxx 播放时帧号就是解码器的帧号，
    // 解码器起点之前那段放静音（cachingreader.cpp:351-380 preroll）。Mac 的 CoreAudio 解码器起点是
    // leadingFrames，可能不是 0（soundsourcecoreaudio.cpp:181,197），所以这里同样在前面补静音；起点 < 0 就丢掉负的那段。
    const SINT first = remaining.start();
    SINT skip = first < 0 ? -first : 0;
    if (first > 0) {
        mono.assign(static_cast<size_t>(first), 0.0f);
    }
    while (!remaining.empty()) {
        auto chunk = remaining.splitAndShrinkFront(std::min<SINT>(65536, remaining.length()));
        const auto readable = proxy.readSampleFrames(
                mixxx::WritableSampleFrames(chunk, mixxx::SampleBuffer::WritableSlice(buffer)));
        remaining = intersect(remaining, proxy.frameIndexRange());
        const CSAMPLE* p = readable.readableData();
        const auto frames = readable.frameIndexRange().length();
        for (SINT i = 0; i < frames; ++i) {
            if (skip > 0) {
                --skip;
                continue;
            }
            loud.add(p[2 * i], p[2 * i + 1]);
            // 和 ffmpeg -ac 1 一样：立体声按 -3 dB 下混，单声道原样（立体声代理把它复制到了两个声道）
            mono.push_back(ch == 1 ? p[2 * i] : 0.70710678f * (p[2 * i] + p[2 * i + 1]));
        }
    }
    const auto y = resample(mono, static_cast<int>(sr.value()), srOut);
    QFile f(outPath);
    if (!f.open(QIODevice::WriteOnly)) {
        std::fprintf(stderr, "写不了：%s\n", outPath.toUtf8().constData());
        return 1;
    }
    f.write(reinterpret_cast<const char*>(y.data()), static_cast<qint64>(y.size() * sizeof(float)));
    QJsonObject o;
    o["loudness"] = std::round(loud.lufs() * 100.0) / 100.0; // LUFS
    o["peak"] = static_cast<double>(loud.peak());             // 采样峰值（线性，满幅 = 1）
    emitLine(QJsonDocument(o).toJson(QJsonDocument::Compact).toStdString());
    return 0;
}

} // namespace

int main(int argc, char** argv) {
    // 协议用单独复制的 stdout，标准输出改到 stderr（Qt / Mixxx 的日志不会混进协议行）
    gOut = fdopen(dup(fileno(stdout)), "w");
    dup2(fileno(stderr), fileno(stdout));
    if (!qEnvironmentVariableIsSet("QT_QPA_PLATFORM")) {
        qputenv("QT_QPA_PLATFORM", "offscreen"); // 不开窗口
    }
    mixxx::Logging::initialize(QString(), mixxx::LogLevel::Warning, mixxx::LogLevel::Warning, mixxx::LogFlag::None);
    MixxxApplication app(argc, argv);
    QTemporaryDir tmp;
    UserSettingsPointer config(new UserSettings(tmp.filePath(QStringLiteral("djstudio-engine.cfg"))));
    ControlDoublePrivate::setUserConfig(config);
    SoundSourceProxy::registerProviders();

    const QStringList args = QCoreApplication::arguments();
    if (args.size() >= 3 && args[1] == QLatin1String("--probe")) {
        const int rc = probeFile(args[2]);
        drainOut();
        tmp.remove();
        std::_Exit(rc);
    }
    if (args.size() >= 5 && args[1] == QLatin1String("--decode")) {
        const int rc = decodeFile(args[2], args[3], args[4].toInt());
        drainOut();
        tmp.remove();
        std::_Exit(rc);
    }

    if (args.size() >= 5 && args[1] == QLatin1String("--render")) {
        auto* engine = new Engine(config);
        const int rc = engine->render(args[2], args[3], args[4].toDouble(), args.size() >= 6 ? args[5].toDouble() : 0.0);
        drainOut();
        tmp.remove();
        std::_Exit(rc);
    }

    const double speed5 = qEnvironmentVariableIsSet("DJSTUDIO_SPEED") ? qEnvironmentVariable("DJSTUDIO_SPEED").toDouble() : 1.0;
    if (qEnvironmentVariable("DJSTUDIO_V5") == QLatin1String("1")) {
        auto* engine = new Engine(config);
        const int rc = engine->run5(speed5, qEnvironmentVariable("DJSTUDIO_AUDIO", QStringLiteral("1")) != QLatin1String("0"));
        drainOut();
        tmp.remove();
        std::_Exit(rc);
    }

    const QByteArray mappingPath = qgetenv("DJSTUDIO_MAPPING");
    if (mappingPath.isEmpty()) {
        std::fprintf(stderr, "DJSTUDIO_MAPPING 未设置\n");
        return 2;
    }
    const QString sys = qEnvironmentVariable("DJSTUDIO_SYSTEM_MAPPINGS",
            QDir(QCoreApplication::applicationDirPath()).filePath(QStringLiteral("res/controllers")));
    const double speed = qEnvironmentVariableIsSet("DJSTUDIO_SPEED")
            ? qEnvironmentVariable("DJSTUDIO_SPEED").toDouble()
            : 1.0;
    const bool audio = qEnvironmentVariable("DJSTUDIO_AUDIO", QStringLiteral("1")) != QLatin1String("0");
    auto* engine = new Engine(config);
    const int rc = engine->run(mappingPath, QDir(sys), speed, audio);
    drainOut();
    tmp.remove();
    // 不逐个析构 Mixxx 的对象（顺序很讲究，退出时也用不着）：直接结束进程
    std::_Exit(rc);
}
