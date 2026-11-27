package com.example.lib

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.tooling.preview.PreviewLightDark
import androidx.compose.ui.tooling.preview.PreviewParameter
import androidx.compose.ui.tooling.preview.PreviewParameterProvider
import androidx.compose.ui.unit.dp

@Composable
fun Greeting(name: String, modifier: Modifier = Modifier) {
    Column(modifier.padding(16.dp)) {
        Text(stringResource(R.string.greeting), style = MaterialTheme.typography.titleMedium)
        Text("Hi, $name!", style = MaterialTheme.typography.bodyLarge)
    }
}

@Preview(name = "Plain")
@Composable
private fun GreetingPreview() {
    MaterialTheme { Surface { Greeting("Compose") } }
}

@PreviewLightDark
@Composable
private fun GreetingLightDarkPreview() {
    MaterialTheme { Surface { Greeting("both themes") } }
}

class NameProvider : PreviewParameterProvider<String> {
    override val values = sequenceOf("Ada", "Grace")
}

@Preview(name = "Names")
@Composable
private fun GreetingNamesPreview(@PreviewParameter(NameProvider::class) name: String) {
    MaterialTheme { Surface { Greeting(name) } }
}
