//+------------------------------------------------------------------+
//| Svyaz: link test between MT5 and the Mac window. NO TRADING.     |
//| Sends account and price once a second, by network and by file.   |
//+------------------------------------------------------------------+
#property copyright "Kirill Leonov"
#property version   "1.00"
#property strict

input string InpUrl = "http://127.0.0.1:47615"; // Window address (add to allowed URLs)

string g_net_ack  = "";
string g_net_rtt  = "";
string g_net_note = "";
long   g_seq      = 0;

string Msg(const string ack, const string rtt)
  {
   MqlTick t;
   if(!SymbolInfoTick(_Symbol, t))
      ZeroMemory(t);
   return "term=MT5&account=" + IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN)) +
          "&symbol=" + _Symbol +
          "&bid=" + DoubleToString(t.bid, _Digits) +
          "&ask=" + DoubleToString(t.ask, _Digits) +
          "&margin=" + DoubleToString(AccountInfoDouble(ACCOUNT_MARGIN_FREE), 2) +
          "&ack=" + ack + "&rtt=" + rtt;
  }

void NetPing()
  {
   char   data[], result[];
   string headers;
   ulong  start = GetMicrosecondCount();
   ResetLastError();
   int code = WebRequest("GET", InpUrl + "/ping?" + Msg(g_net_ack, g_net_rtt), "", 1000, data, result, headers);
   if(code == 200)
     {
      g_net_ack  = CharArrayToString(result, 0, WHOLE_ARRAY, CP_UTF8);
      g_net_rtt  = DoubleToString((GetMicrosecondCount() - start) / 1000.0, 1);
      g_net_note = "OK, " + g_net_rtt + " ms";
     }
   else
      g_net_note = "NO, code " + IntegerToString(code) + ", error " + IntegerToString(GetLastError());
  }

string FilePing()
  {
   string login = IntegerToString(AccountInfoInteger(ACCOUNT_LOGIN));
   string ack   = "";
   int h = FileOpen("svyaz_in_" + login + ".txt", FILE_READ | FILE_TXT | FILE_ANSI | FILE_COMMON | FILE_SHARE_READ | FILE_SHARE_WRITE);
   if(h != INVALID_HANDLE)
     {
      ack = FileReadString(h);
      FileClose(h);
     }
   ResetLastError();
   h = FileOpen("svyaz_out_" + login + ".txt", FILE_WRITE | FILE_TXT | FILE_ANSI | FILE_COMMON | FILE_SHARE_READ);
   if(h == INVALID_HANDLE)
      return "NO, error " + IntegerToString(GetLastError());
   g_seq++;
   FileWriteString(h, Msg(ack, "") + "&seq=" + IntegerToString(g_seq) + "&end=1");
   FileClose(h);
   return "written, last answer: " + (ack == "" ? "none" : ack);
  }

void OnTimer()
  {
   string file_note = FilePing();
   NetPing();
   Comment("Svyaz (link test, no trading)\nNetwork: ", g_net_note, "\nFile: ", file_note);
  }

int OnInit()
  {
   if(!EventSetTimer(1))
      return INIT_FAILED;
   return INIT_SUCCEEDED;
  }

void OnDeinit(const int reason)
  {
   EventKillTimer();
   Comment("");
  }
